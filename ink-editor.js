'use strict';
// ink-editor.js — a handwritten note on screen (design/98).
//
// A note is a file like any other (ink-format.js): it opens in the file
// view, stays in the side list under Open files, shows in recent files, and
// can sit beside a conversation. This is the page you write on.
//
// Input, one rule per pointer kind:
//   pen       writes (its eraser end, or the Eraser tool, erases);
//   mouse     writes too (a Wacom tablet is a pen, a mouse is a slow one);
//   finger    scrolls, 1:1, and never writes unless "Draw with a finger" is on;
//             a hand resting on the screen while the pen is near is ignored;
//   keyboard  types (design/103): on a page with writing, a block of text
//             where the last tap was (its dot gives way to the text), else
//             under the writing; on an empty note, the note becomes a typed
//             (Markdown) note instead. Tools are on Alt (W E S T), so no
//             letter is ever a shortcut while a person types.
//
// Fast, the way the handwriting keyboard taught (~/Projects/iflytek,
// handwriting-ime/fastink and research/ebc; remarkable_customization's
// meridian ink.rs and inkpen):
//   - wet, then set: while the pen moves the line is drawn at the raw
//     samples on a low-latency layer (latency first); on lift it settles
//     once (ink-format.js settle: jitter filter, follower, pressure
//     low-pass) and is painted on its page;
//   - every sample counts: pointerrawupdate where the browser has it (the
//     web's unbuffered dispatch), coalesced samples otherwise, the browser's
//     prediction for the last frame on screens that are not e-ink;
//   - a finished line costs one fill: each page's ink is a canvas, painted
//     one stroke at a time; an eraser repaints only around what it took;
//     pages far from the screen give their canvas back;
//   - on the Android app the app's nib draws the live line (on the e-ink
//     panel's overlay where there is one) and the page only settles it.
//
// While another screen watches, it gets a temporary line as the pen moves.
// The finished edit goes straight to the other screens (ink-live-client.js).
// The server batches those changes into the SVG; on an older server the
// page still saves and merges whole notes. Offline edits stay on the device.
//
// Later layers (design/98 "what comes next") plug in here: the page as a
// picture (pageImage) for reading the writing and for AI commands on a
// selection; an extra layer per page for what an AI adds, kept apart from
// the pen so it can be erased as one.
(function () {
  const F = window.InkFormat, media = window.InkMedia;
  if (!F) return;
  const SVGNS = 'http://www.w3.org/2000/svg';
  const PREF = 'chattering.ink.';
  // The pens a person keeps at hand: three slots in the toolbar, each a pen,
  // a size (an index into its sizes) and a colour ('' = the theme's ink).
  // Tapping a slot takes it; tapping the slot in hand opens the palette.
  const DEFAULT_SLOTS = [{ pen: 'ballpoint', size: 2, color: '' }, { pen: 'pencil', size: 1, color: '' }, { pen: 'highlighter', size: 2, color: '' }];
  // A colour belongs to the mark. Only the local display becomes grey.
  const INKS = [{ c: '', label: 'Ink' }, { c: '#5c5c5c', label: 'Dark grey' }, { c: '#a0a0a0', label: 'Light grey' }, { c: '#ffffff', label: 'White' }];
  const COLOURS = ['Red:c62828','Coral:f26958','Orange:ec7720','Gold:d99a10','Yellow:f6d334','Ochre:b47b34',
    'Lime:99be32','Green:2e7d32','Forest:105635','Mint:56c696','Teal:008783','Cyan:16bad2',
    'Sky:65aeec','Blue:1f5fbf','Navy:19356b','Indigo:4842ae','Violet:8e48d1','Lilac:bd8de8',
    'Pink:ea78b4','Rose:d33263','Wine:8c1b46','Umber:73452d','Sand:d8b489','Black:000000']
    .map(entry => { const [label, hex] = entry.split(':'); return { label, c: '#' + hex }; });
  const TUNING = { pressure: 'Pressure', opacity: 'Opacity', grain: 'Grain', smoothing: 'Stability', tilt: 'Tilt shading' };
  const HIGHLIGHTS = [{ c: '', label: 'Yellow' }, { c: '#8ee08e', label: 'Green' }, { c: '#ffa3cf', label: 'Pink' }, { c: '#8fd2ff', label: 'Blue' }];
  const HIGHLIGHT = '#ffe04a', HIGHLIGHT_EINK = '#c8c8c8';
  const SAVE_AFTER_MS = 1400;
  const PALM_MS = 220;       // a touch right after the pen is still pen-hand bounce
  const PALM_BIG_MS = 1500;  // palm-sized contacts stay blocked much longer after pen activity
  const JOIN_MS = 40;        // a pen that lifts and lands again this fast, this close, never left
  const JOIN_PX = 12;
  const TAP_MIN_MS = 20;     // a one-point touch shorter than this is the digitiser, not a dot
  const PEN_LOG = '~/notes/chattering/pen-log.md';
  const PALM_SIZE = 46;      // css px: a contact wider than this is a hand
  const DOUBLE_TAP_MS = 260; // a second two-finger tap this soon is the device's refresh, not a second undo
  const ZOOM_MIN = 0.08, ZOOM_MAX = 8;
  const ZOOM_STEP = 1.45, PINCH_POWER = 1.35, WHEEL_ZOOM_GAIN = 0.0045;
  const CELL = 512;          // spatial grid cell size in world units
  const TILE_CSS = 384;      // cached tile side in css px at its raster zoom
  const MAX_TILES = 36;      // LRU cap on non-empty tile canvases
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const isCanvas = v => !!(v && v.note && v.note.layout === 'canvas');
  const pref = (k, d) => { try { const v = localStorage.getItem(PREF + k); return v == null ? d : v; } catch { return d; } };
  const setPref = (k, v) => { try { localStorage.setItem(PREF + k, String(v)); } catch {} };
  const e = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const einkNow = () => typeof isEink === 'function' && isEink();
  const einkDevice = () => einkNow() || document.documentElement.dataset.form === 'eink';
  const draftKey = p => 'chattering.ink.draft:' + p;

  let view = null; // the note on screen (one at a time, like the file view)

  // A pen has been used on this device: the side list then offers a note
  // in one tap (✎ beside + new). The e-ink tablet's app says so up front.
  function penSeen() { return pref('pen', '') === '1' || document.documentElement.dataset.form === 'eink'; }
  function notePen() {
    if (pref('pen', '') === '1') return;
    setPref('pen', '1');
    if (typeof renderSideNew === 'function') renderSideNew();
  }
  window.addEventListener('pointerdown', ev => { if (ev.pointerType === 'pen') notePen(); }, { capture: true, passive: true });

  // ---- a new note ----
  // A page, always: Notes.create (notes.js) decides between a page and a
  // typed note; this is the page.
  async function create(project = '', opts = {}) {
    if (window.Notes) return Notes.create(project, { ...opts, kind: 'ink' });
    return null;
  }
  function noteTitle(now = new Date()) {
    return 'Note · ' + now.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }) + ' ' + now.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }

  // ---- mounting into the file view (filesmode.js calls this) ----
  async function mount(ws) {
    const host = $('ffCompare');
    if (!host || fileWs !== ws) return;
    ws.inkView?.dispose();
    ws.readOnly = false;
    const slots = loadSlots();
    const slotNow = Math.max(0, Math.min(2, Number(pref('slot', '0')) || 0));
    host.innerHTML = `<div class="doc-view ink-view" data-tool="pen">
      <header class="live-file-head ink-head">
        <button id="liveBack" title="${e(liveBackLabel(ws).slice(2))}: return to the previous view"><span class="lf-back-arrow">←</span><span class="lf-wide">${e(liveBackLabel(ws).slice(2))}</span></button>
        ${liveFileNameHtml(ws)}
        <button type="button" id="inkConnection" title="Ink sharing on this note">Connecting…</button>
        <span id="docStatus" role="status">Opening…</span>
        <div class="ink-tools" role="toolbar" aria-label="Writing tools">
          <span class="ink-slots" role="group" aria-label="Your pens">${[0, 1, 2].map(i => `<button type="button" class="ink-slot" data-ink-slot="${i}" aria-pressed="false"></button>`).join('')}</span>
          <button type="button" class="ink-tool" data-ink-tool="pan" aria-pressed="false" hidden title="Hand / Pan (Alt+H · or hold Space / drag with a finger)">${icon('pan')}<span class="ink-label">Pan</span></button>
          <button type="button" class="ink-tool" data-ink-tool="eraser" aria-pressed="false" title="Eraser (Alt+E): touch a line or a typed text to remove it. The pen's eraser end works too. Tap again for more">${icon('eraser')}<span class="ink-label">Eraser</span></button>
          <button type="button" class="ink-tool" data-ink-tool="lasso" aria-pressed="false" title="Select (Alt+S): circle lines and typed text to move them, delete them, or ask about them">${icon('lasso')}<span class="ink-label">Select</span></button>
          <button type="button" class="ink-tool" data-ink-tool="text" aria-pressed="false" title="Text (Alt+T): tap where the text goes, or tap a typed text to change it. With a keyboard, just type">${icon('text')}<span class="ink-label">Text</span></button>
          <button type="button" class="ink-tool" id="inkUndo" disabled title="Undo (${e(modKey('Z'))} · 2-finger tap)">${icon('undo')}</button>
          <button type="button" class="ink-tool" id="inkRedo" disabled title="Redo (${e(modKey('Shift+Z'))} · 3-finger tap)">${icon('redo')}</button>
          ${einkDevice() && typeof window.ChatteringInk?.refreshScreen === 'function' ? `<button type="button" class="ink-tool" id="inkRefresh" aria-label="Refresh e-ink screen" title="Clear ghosting without reloading the note">${icon('refresh')}<span class="ink-label">Refresh</span></button>` : ''}
          <button type="button" class="ink-tool ink-type-note" id="inkTypeNote" hidden title="Make this empty note a typed note, and type it (or just start typing)">${icon('keyboard')}<span class="ink-label">Type instead</span></button>
          <button type="button" class="ink-tool" id="inkPageBtn" aria-haspopup="dialog" aria-expanded="false" title="Paper, pages, picture, finger">${icon('page')}<span class="ink-label">Page</span></button>
        </div>
        <div class="ink-pop ink-palette" id="inkPalette" role="dialog" aria-label="Pen" hidden>
          <div class="ink-family" role="group" aria-label="Instrument family">${Object.keys(F.FAMILIES).map(k => `<button type="button" data-family="${k}">${k}</button>`).join('')}</div>
          <div class="ink-pens" role="group" aria-label="Pen">${F.PEN_ORDER.map(id => `<button type="button" class="ink-pen" data-ink-pen="${id}" aria-pressed="false"><svg class="ink-sample" viewBox="0 0 120 56" aria-hidden="true"></svg><span>${e(F.PENS[id].label)}</span></button>`).join('')}</div>
          <div class="ink-pop-row"><span class="ink-pop-label">Size</span><div class="ink-sizes" role="group" aria-label="Size">${[0, 1, 2, 3, 4].map(k => `<button type="button" class="ink-size" data-ink-size="${k}" aria-pressed="false" title="Size ${k + 1}"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/></svg></button>`).join('')}</div></div>
          <canvas class="ink-preview" width="720" height="140" aria-label="Sample stroke"></canvas>
          ${window.InkLab ? '<button type="button" id="inkLabOpen">Pen lab <small>Replay & compare →</small></button>' : ''}
          <div class="ink-pop-row"><span class="ink-pop-label">Colour</span><input id="inkCustom" type="color" aria-label="Custom colour"><input id="inkHex" aria-label="Hex colour" size="7" maxlength="7" placeholder="#336699" spellcheck="false"><span id="inkName"></span></div>
          <div class="ink-colours" role="group" aria-label="Colour"></div>
          <details class="ink-adjust"><summary>Fine-tune & save pen</summary>
            ${Object.entries(TUNING).map(([k,label])=>`<label>${label}<input data-tune="${k}" type="range" min="${F.BRUSH_RANGES[k][0]}" max="${F.BRUSH_RANGES[k][1]}" step="0.05"><output></output></label>`).join('')}
            <div id="inkSensors" class="ink-menu-hint"></div>
            <div class="ink-pop-row"><input id="inkPresetName" maxlength="24" placeholder="Pen name" aria-label="Pen name"><button type="button" id="inkPresetSave">Save</button><button type="button" id="inkReset">Reset</button></div>
          </details><div id="inkPresets"></div>
        </div>
        <div class="ink-pop ink-erasemenu" id="inkEraseMenu" role="dialog" aria-label="Eraser" hidden>
          <span class="ink-menu-hint">Touch a line to remove the whole line. The pen's eraser end does the same.</span>
          <button type="button" id="inkClearPage">Clear this page</button>
        </div>
        <div class="ink-pop ink-pagemenu" id="inkPageMenu" role="dialog" aria-label="Page" hidden>
          <span class="ink-pop-label">Handwriting</span>
          <button type="button" id="inkReadPage" title="Recognize handwriting into searchable sentences (Alt+R)">Read handwriting</button>
          <button type="button" id="inkTidyPage" title="Straighten baselines, smooth slant &amp; polish handwriting (Alt+B)">Tidy handwriting</button>
          <button type="button" id="inkSemOpen">Handwriting text</button>
          <span class="ink-pop-label">Surface</span>
          <div class="ink-layouts" role="group" aria-label="Surface">
            <button type="button" data-ink-layout="canvas">Infinite canvas</button>
            <button type="button" data-ink-layout="pages">A4 pages</button>
          </div>
          <span class="ink-pop-label">Paper</span>
          <div class="ink-papers" role="group" aria-label="Paper">${F.PAPERS.map(p => `<button type="button" data-ink-paper="${p}">${p[0].toUpperCase() + p.slice(1)}</button>`).join('')}</div>
          <button type="button" id="inkAddPage">Add a page</button>
          <button type="button" id="inkPng">Download this page as a picture</button>
          <button type="button" id="inkVector">Download vector SVG · detailed ink</button>
          <button type="button" id="inkArt">Download mixed SVG · PNG textures</button>
          <button type="button" id="inkUndoDrawing" hidden>Undo last agent drawing</button>
          <button type="button" id="inkFinger" aria-pressed="false">Draw with a finger</button>
          <button type="button" id="inkHoverCursor" aria-pressed="false" title="Show a ring under your pen tip on this screen. Watching computers still see your live laser pointer when off.">Show pen hover on this screen</button>
          ${typeof OpenFiles !== 'undefined' ? `<button type="button" data-keep-menu="${e(ws.path)}">${e(OpenFiles.menuLabel(ws.path))}</button>` : ''}
          ${typeof Pair !== 'undefined' && ws.placement !== 'beside' ? '<button type="button" id="inkBeside">☷ A conversation beside</button>' : ''}
          ${typeof Beside !== 'undefined' && ws.placement !== 'beside' ? '<button type="button" id="inkToBeside">◨ Put this note beside</button>' : ''}
          ${ws.project ? '<button type="button" id="liveBrowse">Browse this folder</button>' : ''}
          <span class="ink-menu-hint">Pen writes · 1 finger pans · 2 fingers pinch-zoom · 2-finger tap undoes · 3-finger tap redoes · Alt+H pan · Alt+W pen</span>
          <span class="ink-menu-hint" id="inkPenMode"></span>
          <span class="ink-menu-hint" id="inkShareMode"></span>
          <button type="button" id="inkWebPen" hidden></button>
        </div>
      </header>
      <div class="fw-banner" id="fwBanner" hidden></div>
      <div class="ink-stage">
        <div class="ink-scroll" tabindex="0" aria-label="Note canvas. Write with a pen or the mouse; pan with a finger, Hand tool, Space+drag, or wheel; pinch or Ctrl+wheel to zoom; type to add text."><div class="ink-pages"></div></div>
        <canvas class="ink-live" aria-hidden="true"></canvas>
        <canvas class="ink-live ink-predict" aria-hidden="true"></canvas>
        <div class="ink-local-cursor" hidden aria-hidden="true"></div>
        <div class="ink-drawing-bar" hidden role="group" aria-label="Drawing preview">
          <button type="button" data-drawing="find" title="Go to the proposed drawing">Draft</button>
          <button type="button" data-drawing="compare" aria-pressed="false">Original</button>
          <button type="button" data-drawing="cancel">Stop</button>
          <button type="button" data-drawing="apply">Keep</button>
        </div>
        <div class="ink-tidy-bar" hidden role="group" aria-label="Tidy handwriting">
          <button type="button" data-tidy="subtle" aria-pressed="false" title="Gentle alignment">Subtle</button>
          <button type="button" data-tidy="balanced" aria-pressed="true" title="Balanced alignment and smoothing">Balanced</button>
          <button type="button" data-tidy="crisp" aria-pressed="false" title="Stronger straightening and consistency">Crisp</button>
          <span class="ink-tidy-sep" aria-hidden="true"></span>
          <button type="button" data-tidy="compare" aria-pressed="false" title="Toggle original handwriting">Original</button>
          <button type="button" data-tidy="undo">Undo</button>
          <button type="button" data-tidy="keep">Keep</button>
        </div>
        <aside class="ink-sem-panel" hidden aria-label="Recognized handwriting text">
          <div class="ink-sem-head">
            <strong id="inkSemTitle">Handwriting text</strong>
            <span class="ink-sem-badge" id="inkSemBadge">Not read</span>
            <button type="button" data-sem="read" title="Recognize handwriting on this page">Read</button>
            <button type="button" data-sem="close" aria-label="Close text panel">×</button>
          </div>
          <div class="ink-sem-body" id="inkSemBody"></div>
          <div class="ink-sem-foot" id="inkSemFoot"></div>
        </aside>
        <div class="ink-hud" role="group" aria-label="Canvas view" hidden>
          <button type="button" id="inkTextPill" hidden title="Show recognized handwriting text (Alt+R)">Text</button>
          <button type="button" id="inkBackToInk" hidden title="Jump back to your latest writing">↩ Writing</button>
          <button type="button" id="inkFollow" aria-pressed="true" hidden title="Follow the other screen as it moves and writes (Alt+F)">Following</button>
          <button type="button" id="inkZoomOut" title="Zoom out (${e(modKey('-'))})">−</button>
          <button type="button" id="inkZoomPct" title="Reset zoom to 100% (${e(modKey('0'))})">100%</button>
          <button type="button" id="inkZoomIn" title="Zoom in (${e(modKey('='))})">+</button>
          <button type="button" id="inkFit" title="Fit all writing in view (click again to jump to latest writing)">Fit</button>
        </div>
      </div>
    </div>`;
    const root = host.querySelector('.ink-view');
    const savedHover = pref('hoverCursor', '');
    const v = view = ws.inkView = {
      ws, root, disposed: false, note: null, base: null, baseSha: '', rev: 0, savedRev: 0, saving: false, again: false, timer: 0,
      tool: 'pen', slots, slot: slotNow, width: 2.6, penId: 'ballpoint', color: '', finger: pref('finger', '0') === '1', undo: [], redo: [], pages: [], pageW: 0,
      scroll: root.querySelector('.ink-scroll'), pagesEl: root.querySelector('.ink-pages'), canvas: root.querySelector('.ink-live:not(.ink-predict)'), predict: root.querySelector('.ink-predict'),
      localCursorEl: root.querySelector('.ink-local-cursor'),
      hud: root.querySelector('.ink-hud'),
      status: $('docStatus'), connection: $('inkConnection'), cleanups: [], draw: null, pan: null, pinch: null, lastPen: 0, scale: 1,
      cam: { x: 0, y: 0, zoom: 1 }, follow: true, peers: new Map(), wetCanvas: new Map(), touches: new Map(),
      localHover: savedHover === '' ? !einkDevice() : savedHover === '1', localCursor: null, localCursorLook: '', remoteCursors: new Map(), pageCursorLayers: new Map(),
      stageCache: null,
      remoteRaf: 0, cursorSentAt: 0, cursorSentKey: '', cursorOffTimer: 0, nativeCursorAt: 0,
      bridgeCursor: typeof nativeInk()?.setCursorActive === 'function', sendingCursor: false,
      grid: new Map(), tiles: new Map(), emptyTiles: new Set(), tileZoom: 1, strokeOrd: 0, qgen: 0,
      wet: new Map(), previewId: 1 + Math.floor(Math.random() * 0x7ffffffe),
      bridgePreview: typeof nativeInk()?.setInkPreview === 'function', webPen: false,
      setCamera: (x, y, zoom, opts) => setCamera(v, x, y, zoom, opts),
      fit: opts => fitCanvas(v, opts),
      dispose() { disposeView(v); },
    };
    $('liveBack').onclick = () => liveFileGoBack(ws);
    applySlot(v);
    wireHeader(v);
    let d;
    try { d = await (await fetch('/api/file/read?' + new URLSearchParams({ path: ws.path }))).json(); }
    catch { d = { error: 'Could not reach this computer.' }; }
    if (v.disposed || fileWs !== ws) return;
    if (d.error) return fail(v, 'Could not open the note. ' + d.error);
    let note;
    try { note = F.parse(d.text); } catch (err) { return fail(v, 'This file is not a note Chattering can read: ' + err.message + '. It opens as text from Browse.'); }
    ws.readOnly = d.canAct === false;
    if (ws.readOnly) lockTools(v);
    // A page loaded while the hub was waiting to restart could have the
    // editor but not its two new scripts. Retry before falling back silently.
    if (d.inkLive && !window.InkLive) await loadInkStream();
    if (v.disposed || fileWs !== ws) return;
    const live = d.inkLive && note.format === F.FORMAT && window.InkLive;
    v.base = live ? note : F.parse(d.text); v.baseSha = d.sha; v.note = note;
    // An old running server rejects unknown brush/semantics fields at sync time.
    v.forceEnabled = d.inkPressure === 1;
    v.semanticsEnabled = d.inkSemantics === 1;
    v.tidyPreset = pref('tidyPreset', 'balanced');
    v.tidy = null;
    v.semOpen = false;
    v.semReading = false;
    v.semSel = null;
    v.force = readForce();
    applySlot(v);
    const refreshForce = e => {
      if (e.key !== PREF+'force' || v.disposed || v.lab) return;
      v.force=readForce(); applySlot(v); native(v,true);
    };
    window.addEventListener('storage',refreshForce);
    v.cleanups.push(()=>window.removeEventListener('storage',refreshForce));
    if (!ws.readOnly) restoreDraft(v, d);
    showTitle(v);
    ensureTrail(v);
    layout(v);
    renderAll(v);
    wireInput(v);
    wireLifecycle(v);
    watchHoles(v);
    startLog(v);
    paintTools(v);
    setStatus(v, ws.readOnly ? 'Read only' : v.rev !== v.savedRev ? 'Unsaved' : 'Saved');
    if (live) {
      const restored = v.rev !== v.savedRev;
      wireDrawing(v, d.path);
      v.live = live.start({ path: d.path, sha: d.sha, note: v.base, writable: !ws.readOnly,
        onDrawing: m => drawingMessage(v, m),
        created: /\bdata-created\s*=/.test(d.text) ? note.created : '',
        show: (next, page) => showRemote(v, next, page),
        busy: () => !!(v.draw?.erase || v.drag || v.converting),
        status: state => liveStatus(v, state),
        wet: m => wetLine(v, m), dry: source => clearWet(v, source),
        onView: m => onPeerView(v, m), onViewOff: source => onPeerViewOff(v, source),
        onCursor: m => onPeerCursor(v, m), onCursorOff: source => onPeerCursorOff(v, source),
      });
      // A draft from a page before streaming ink: publish its changes once.
      if (restored) for (let i = 0; i < v.note.pages.length; i++) v.live.local(v.note, i);
      v.base = null; // the stream now owns the disk checkpoint
    } else v.connection.textContent = 'Save only';
    v.diskChanged = () => v.live ? v.live.diskChanged() : refreshFromDisk(v);
    if (typeof liveFileRememberOpen === 'function') liveFileRememberOpen(ws);
    if (typeof liveFilePlaced === 'function' && ws.placement === 'beside') liveFilePlaced(ws);
    // Opening a note puts you where you left it, else on its last page (or framing canvas content).
    const savedPlace = pref('place:' + ws.path, '');
    requestAnimationFrame(() => {
      if (v.disposed) return;
      if (isCanvas(v)) {
        let cam = null;
        try { const parsed = JSON.parse(savedPlace); if (parsed && Number.isFinite(parsed.x) && Number.isFinite(parsed.y) && Number.isFinite(parsed.z)) cam = parsed; } catch {}
        if (cam) setCamera(v, cam.x, cam.y, cam.z, { user: false, settle: true });
        else if (!F.isBlankNote(v.note)) fitCanvas(v, { maxZoom: 1, user: false });
        else { sizeBoard(v); scheduleComposite(v); }
      } else {
        const at = Number(savedPlace);
        if (Number.isFinite(at) && at > 0) v.scroll.scrollTop = at * v.scroll.scrollHeight;
        else if (v.note.pages.length > 2) v.pages[v.note.pages.length - 2]?.el.scrollIntoView({ block: 'start' });
      }
      v.scroll.focus({ preventScroll: true });
      holesSoon(v, 40);
    });
    native(v, true);
    syncNativeCursor(v);
  }

  async function loadInkStream() {
    for (const [name, src] of [['InkChanges', '/ink-changes.js'], ['InkLive', '/ink-live-client.js']]) {
      if (window[name]) continue;
      await new Promise(done => {
        const s = document.createElement('script'); s.src = src;
        s.onload = s.onerror = done; document.head.appendChild(s);
      });
    }
  }
  async function ensureInkEnhancers() {
    for (const [name, src] of [['InkSemantics', '/ink-semantics.js'], ['InkBeautify', '/ink-beautify.js']]) {
      if (window[name]) continue;
      await new Promise(done => {
        const s = document.createElement('script'); s.src = src;
        s.onload = s.onerror = done; document.head.appendChild(s);
      });
    }
  }

  // The note's own name (its <title>) instead of the file's; a tap renames
  // it. The file keeps its dated name, so links to it never break.
  function showTitle(v) {
    const el = $('ffTitle');
    if (!el || v.disposed) return;
    el.textContent = v.note.title || el.textContent;
    el.classList.add('ink-title');
    el.title = (v.note.title ? v.note.title + '\n' : '') + v.ws.path + '\nClick to rename';
    el.onclick = () => {
      if (v.ws.readOnly) return;
      const name = prompt('Name this note', v.note.title || '');
      if (name == null || !name.trim() || name.trim() === v.note.title) return;
      const from = v.note.title;
      v.note.title = name.trim().slice(0, 200);
      commit(v, { type: 'title', from, to: v.note.title });
      showTitle(v);
    };
  }
  function fail(v, text) {
    v.status.textContent = 'Could not open';
    v.pagesEl.innerHTML = `<p class="ink-message" role="alert">${e(text)}</p>`;
  }
  function setStatus(v, text) { if (!v.disposed && v.status && v.status.textContent !== text) v.status.textContent = text; }
  function lockTools(v) {
    for (const b of v.root.querySelectorAll('.ink-tools button:not(#inkPageBtn):not(#inkRefresh):not([data-ink-tool="pan"]), [data-ink-paper], [data-ink-layout], #inkClearPage, #inkAddPage, #inkTidyPage')) b.disabled = true;
    native(v, false);
  }
  function syncNativeCursor(v) {
    if (!v || !v.bridgeCursor) return;
    const popOpen = !!v.root.querySelector('.ink-pop:not([hidden])');
    const want = !v.disposed && !!v.note && !popOpen && (v.localHover || !!v.live?.cursorEnabled);
    if (want === v.sendingCursor) return;
    v.sendingCursor = want;
    try {
      if (want) window.ChatteringInk.setPixelRatio?.(devicePixelRatio);
      window.ChatteringInk.setCursorActive(want);
    } catch {}
  }
  function liveStatus(v, state) {
    const { ready, writable, dirty, unsaved, error, screens, previews, legacy } = state;
    if (v.disposed) return;
    if (!writable && !v.ws.readOnly) { v.ws.readOnly = true; lockTools(v); }
    if (!dirty) {
      v.savedRev = v.rev;
      if (v.oldDraft && ready) { dropDraft(v); v.oldDraft = false; }
    }
    const prevScreens = v.sync?.screens || 0;
    v.sync = state;
    const badge = !ready ? 'Reconnecting' : legacy ? 'Save only' : screens ? 'Live · ' + screens : 'On lift';
    if (v.connection.textContent !== badge) {
      v.connection.textContent = badge;
      logLine(v, { event: 'stream', ready, screens, previews, legacy });
    }
    if (isCanvas(v) && ready && previews > 0 && screens > prevScreens && (v.userActiveAt || 0) > 0) {
      broadcastView(v, true, true);
    }
    if (screens <= 1) {
      if (v.peers.size) { v.peers.clear(); scheduleComposite(v); }
      if (v.remoteCursors.size) onPeerCursorOff(v);
    }
    paintHud(v);
    const sendMotion = ready && writable && previews > 0;
    if (v.bridgePreview && sendMotion !== v.sendingMotion) {
      v.sendingMotion = sendMotion;
      try { window.ChatteringInk.setInkPreview(sendMotion ? v.previewId : 0); } catch {}
    }
    syncNativeCursor(v);
    const label = !writable ? 'Read only' : dirty ? 'Unsaved' : unsaved ? 'Live' : 'Saved';
    setStatus(v, error ? '⚠ ' + error : label);
    if (!$('inkPageMenu')?.hidden) paintShareMode(v);
  }

  // ---- header ----
  function icon(name) {
    const paths = {
      pen: '<path d="M3 13l1-3 7-7 2 2-7 7-3 1z"/><path d="M9.5 4.5l2 2"/>',
      pan: '<path d="M5.5 8.5V4.2a.9.9 0 011.8 0v3.3m0-4.3a.9.9 0 011.8 0v4.3m0-3.3a.9.9 0 011.8 0v3.8m0-2.3a.9.9 0 011.8 0v4.3c0 2.5-1.6 4.2-4 4.2H7.6c-1.8 0-3-1-3.8-2.6L2.3 9.2a.95.95 0 011.6-1l1.6 1.8V8.5z"/>',
      eraser: '<path d="M6 13h7"/><path d="M2.5 9.5l6-6 4 4-5.5 5.5H5z"/><path d="M5.5 6.5l4 4"/>',
      undo: '<path d="M5 3L2 6l3 3"/><path d="M2 6h7a4 4 0 010 8H6"/>',
      redo: '<path d="M11 3l3 3-3 3"/><path d="M14 6H7a4 4 0 000 8h3"/>',
      refresh: '<path d="M14 2v5H9M14 7A6 6 0 1 0 13 11"/>',
      page: '<path d="M4 2h6l3 3v9H4z"/><path d="M10 2v3h3"/><path d="M6 8h5M6 10.5h5"/>',
      lasso: '<path d="M8 2.5c3.3 0 5.5 1.7 5.5 3.8S11.3 10 8 10 2.5 8.4 2.5 6.3 4.7 2.5 8 2.5z" stroke-dasharray="2.2 1.8"/><path d="M4.6 9.2c-.9 1.1-.6 2.6.7 3l-.6 2.3"/>',
      text: '<path d="M3 4V2.5h10V4"/><path d="M8 2.5v11"/><path d="M6 13.5h4"/>',
      keyboard: '<rect x="1.5" y="4" width="13" height="8.5" rx="1.2"/><path d="M4 7h.01M6.5 7h.01M9 7h.01M11.5 7h.01M5 10h6"/>',
    };
    return `<svg class="ink-icon" viewBox="0 0 16 16" aria-hidden="true">${paths[name]}</svg>`;
  }

  // ---- pens at hand ----
  function loadSlots() {
    let list = null;
    try { list = JSON.parse(pref('slots', '')); } catch {}
    if (!Array.isArray(list) || list.length !== 3) {
      list = DEFAULT_SLOTS.map(x => ({ ...x }));
      // The width chosen before there were pens: the ballpoint's nearest size.
      const old = Number(pref('width', ''));
      if (old > 0) { const sz = F.PENS.ballpoint.sizes; list[0].size = sz.reduce((b, w, k) => Math.abs(w - old) < Math.abs(sz[b] - old) ? k : b, 0); }
    }
    return list.map((x, i) => ({
      pen: x && Object.hasOwn(F.PENS, x.pen) ? x.pen : DEFAULT_SLOTS[i].pen,
      ...(F.validBrush(x?.brush) ? { brush: x.brush } : {}),
      size: Math.max(0, Math.min(4, Math.round(Number(x && x.size)))) || 0,
      color: typeof (x && x.color) === 'string' && /^(#[0-9a-f]{6})?$/i.test(x.color) ? x.color : '',
    }));
  }
  function saveSlots(v) { setPref('slots', JSON.stringify(v.slots)); setPref('slot', v.slot); }
  // The slot in hand becomes the pen: its width, its look, and the app's nib.
  function readForce() {
    try { const a=JSON.parse(pref('force','null')); return F.validForce(a)?a:null; } catch { return null; }
  }
  function applySlot(v) {
    const sl = v.slots[v.slot], pen = F.PENS[sl.pen];
    v.penId = sl.pen; v.color = sl.color; v.width = pen.sizes[sl.size];
    v.brush = v.forceEnabled ? F.forDevice(pen,sl.brush,v.force) : sl.brush;
  }
  function savedList(key) {
    try { const a = JSON.parse(pref(key, '[]')); return Array.isArray(a) ? a : []; } catch { return []; }
  }
  function colourChoices(penId) {
    return penId === 'highlighter' ? [...HIGHLIGHTS, ...INKS.slice(1), ...COLOURS] : [...INKS, ...COLOURS];
  }
  const hexColour = c => typeof c === 'string' && /^#[a-f0-9]{6}$/i.test(c);
  function colourName(sl) {
    const choices = colourChoices(sl.pen);
    const exact = choices.find(o => o.c === sl.color);
    if (exact) return exact.label;
    if (!hexColour(sl.color)) return 'Ink';
    const rgb = c => [1,3,5].map(i => parseInt(c.slice(i,i+2),16));
    const target = rgb(sl.color);
    const distance = c => rgb(c).reduce((sum,v,i)=>sum+(v-target[i])**2,0);
    const nearest = choices.filter(o=>o.c).reduce((a,b)=>distance(a.c)<distance(b.c)?a:b);
    return '≈' + nearest.label;
  }
  function greyChannel(c) {
    if (!hexColour(c)) return 0;
    const [r,g,b] = [1,3,5].map(i=>parseInt(c.slice(i,i+2),16));
    if (r===g && g===b) return r;
    return Math.round(20 + .7*(.2126*r+.7152*g+.0722*b));
  }
  function displayColour(c) {
    if (!c || !einkDevice()) return c;
    const grey = greyChannel(c); return `rgb(${grey},${grey},${grey})`;
  }
  function chooseColour(v, color) {
    if (color && !hexColour(color)) return;
    v.slots[v.slot].color = color;
    if (color) setPref('recentColours', JSON.stringify([color,...savedList('recentColours').filter(c=>hexColour(c)&&c!==color)].slice(0,6)));
    choose(v);
  }
  function familyOf(id) { return Object.keys(F.FAMILIES).find(k=>F.FAMILIES[k].includes(id)); }
  function savedPens() {
    return savedList('presets').filter(p=>p && typeof p.name==='string' && Object.hasOwn(F.PENS,p.pen) && Number.isInteger(p.size) && p.size>=0 && p.size<5 && (p.color==='' || hexColour(p.color)) && (!p.brush || F.validBrush(p.brush))).slice(0,32);
  }
  function savePreset(name,slot) {
    const rest=savedPens().filter(p=>p.name!==name);
    if (rest.length>=32) return false;
    setPref('presets',JSON.stringify([{...slot,name},...rest]));
    return savedPens()[0]?.name===name;
  }
  function openPenLab(v, selectedStroke) {
    if (v.lab || v.disposed || v.ws.readOnly || !window.InkLab) return;
    finishPending(v); commitEdit(v);
    const page=v.sel?.page ?? visiblePage(v), history=v.note.pages[page].strokes.slice();
    const source=selectedStroke || history.at(-1);
    closePops(v); native(v,false);
    const slot=v.slot;
    v.lab=window.InkLab.open({root:v.root,source,history,slot:v.slots[slot],nameOf:colourName,mono:einkDevice(),
      paint:(ctx,s)=>fillStroke(v,ctx,s,null,true),save:savePreset,
      forceEnabled:v.forceEnabled, profile:v.force,
      calibrate:anchors=>{
        if (!v.forceEnabled || (anchors && !F.validForce(anchors))) return false;
        const data=JSON.stringify(anchors);
        setPref('force',data);
        if(pref('force','')!==data) return false;
        v.force=anchors; applySlot(v); return true;
      },
      close:()=>{v.lab=null; if(!v.disposed){native(v,true);syncNativeCursor(v);}},
      use:sl=>{v.slots[slot]=sl;pickSlot(v,slot);},
      replace:(from,draft)=>{
        if(v.disposed || v.ws.readOnly || !v.note.pages[page]?.strokes.includes(from)) return false;
        clearSel(v);
        const to=penStroke(draft,{pts:draft.pts,w:draft.w,t0:Math.max(Date.now(),from.t0+1),dur:from.dur});
        const op={type:'restyle',page,from,to};
        apply(v,op,false);commit(v,op);return true;
      },
    });
  }
  function wireArt(v) {
    const pal = $('inkPalette');
    if ($('inkLabOpen')) $('inkLabOpen').onclick=()=>openPenLab(v);
    pal.querySelectorAll('[data-family]').forEach(b=>b.onclick=()=>{ v.family=b.dataset.family; paintPalette(v); });
    $('inkCustom').onchange = ev=>chooseColour(v,ev.target.value);
    $('inkHex').onchange = ev=>{
      const c = '#' + ev.target.value.replace(/^#/,'').toLowerCase();
      if (hexColour(c)) chooseColour(v,c); else { toastSafe('Use six digits, e.g. #336699'); paintPalette(v); }
    };
    pal.querySelectorAll('[data-tune]').forEach(input=>input.oninput=()=>{
      const sl = v.slots[v.slot], k=input.dataset.tune;
      sl.brush = { ...sl.brush, [k]: k==='smoothing' ? +(1.2-input.valueAsNumber).toFixed(2) : input.valueAsNumber };
      saveSlots(v); applySlot(v); paintTuning(v);
    });
    $('inkReset').onclick=()=>{delete v.slots[v.slot].brush;choose(v);};
    $('inkPresetSave').onclick=()=>{
      const name=$('inkPresetName').value.trim();
      if (!name) return $('inkPresetName').focus();
      if (!savePreset(name,v.slots[v.slot])) return toastSafe('Could not save the pen. Check the preset limit (32).');
      $('inkPresetName').value=''; paintPalette(v);
    };
    $('inkPresets').onclick=ev=>{
      const b=ev.target.closest('[data-preset]'); if (!b) return;
      const list=savedPens(), i=Number(b.dataset.preset), {name,...sl}=list[i];
      if (b.hasAttribute('data-remove')) { list.splice(i,1); setPref('presets',JSON.stringify(list)); paintPalette(v); }
      else { v.slots[v.slot]=sl; v.family=familyOf(sl.pen); choose(v); }
    };
    $('inkArt').onclick=()=>{closePops(v);downloadPage(v,true);};
    $('inkVector').onclick=()=>{closePops(v);downloadPage(v,'vector');};
  }
  function paintTuning(v) {
    const sl=v.slots[v.slot], pen=F.PENS[sl.pen];
    const defaults=media ? media.controls(sl.pen) : {opacity:1,pressure:1,grain:F.appearance({pen:sl.pen}).grain,smoothing:.5,tilt:1};
    $('inkPalette').querySelectorAll('[data-tune]').forEach(input=>{
      const k=input.dataset.tune, val=sl.brush?.[k]??defaults[k];
      input.parentElement.hidden=media ? !Object.hasOwn(defaults,k) : (k==='tilt'&&!pen.tilt&&!F.isLead(pen))||(k==='grain'&&pen.fill!=='grain');
      if (input.parentElement.hidden) return;
      input.value=k==='smoothing'?1.2-val:val;
      input.nextElementSibling.value=Math.round(input.valueAsNumber*100)+'%';
    });
    $('inkSensors').textContent = v.tiltSeen ? 'Pen tilt detected' : 'No tilt detected yet · pressure still works';
    const c=$('inkPalette').querySelector('canvas').getContext('2d');
    c.setTransform(2,0,0,2,0,0); c.clearRect(0,0,360,70);
    const s=sampleStroke(sl.pen,Math.min(34,pen.sizes[sl.size]*1.6),360,70);
    if (F.isLead(pen)) {
      // A light upright line, then the side of the lead, then a firm point.
      s.w=Math.min(11,s.w);
      s.samples=[0,0,55,0,0,90,-1,850,0,330,100,10,90,-1,1700,0,310,200,61,90,-1,2550,0,520,300,32,90,-1,3400,0,100,400,0,90,-1];
    } else if (pen.tilt) s.samples=[0,0,250,0,0,0,-1,1700,0,800,100,55,0,-1,3400,0,250,200,0,0,-1];
    fillStroke(v,c,{...s,color:sl.color,brush:v.brush},null,true);
  }
  // A sample of a pen: an S across the box, pressure rising then falling,
  // drawn with the page's own shape (the same function the page fills).
  function sampleStroke(penId, w, width = 120, height = 56) {
    const pts = [], n = 28;
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      pts.push(10 + t * (width - 20), height / 2 - Math.sin(t * Math.PI * 2) * height * 0.24, 0.25 + 0.55 * Math.sin(t * Math.PI));
    }
    return { pts, w, pen: penId === 'ballpoint' ? '' : penId, color: '' };
  }
  function sampleSvg(svg, penId, w, color) {
    const box = svg.viewBox.baseVal;
    const s = sampleStroke(penId, w, box.width, box.height);
    const kind = F.PENS[penId].fill;
    const fill = displayColour(color) || (kind === 'highlight' ? (einkDevice() ? HIGHLIGHT_EINK : HIGHLIGHT) : 'currentColor');
    const op = F.appearance(s).opacity * (kind === 'grain' ? 0.6 + 0.4 * F.medianPressure(s) : 1);
    svg.innerHTML = `<path d="${F.outline(s)}" fill="${fill}" fill-opacity="${op.toFixed(2)}"${color === '#ffffff' ? ' stroke="currentColor" stroke-width="0.6"' : ''}/>`;
  }

  function wireHeader(v) {
    const root = v.root;
    wireArt(v);
    root.querySelectorAll('[data-ink-slot]').forEach(b => b.onclick = () => {
      const i = Number(b.dataset.inkSlot);
      if (v.tool === 'pen' && v.slot === i) return togglePop(v, 'inkPalette');
      pickSlot(v, i);
    });
    root.querySelector('[data-ink-tool=eraser]').onclick = () => {
      if (v.tool === 'eraser') return togglePop(v, 'inkEraseMenu');
      setTool(v, 'eraser');
    };
    $('inkPageBtn').onclick = v.connection.onclick = () => togglePop(v, 'inkPageMenu');
    $('inkWebPen').onclick = () => {
      v.webPen = !v.webPen;
      closePops(v);
      if (v.webPen) toastSafe('Streaming the pen tip. The tablet draws more slowly until you switch back.');
    };
    $('inkTypeNote').onclick = () => { closePops(v); toTyped(v); };
    root.querySelector('[data-ink-tool=pan]').onclick = () => { closePops(v); setTool(v, v.tool === 'pan' ? 'pen' : 'pan'); };
    root.querySelector('[data-ink-tool=lasso]').onclick = () => { closePops(v); setTool(v, 'lasso'); };
    root.querySelector('[data-ink-tool=text]').onclick = () => { closePops(v); setTool(v, 'text'); };
    root.querySelectorAll('[data-ink-pen]').forEach(b => b.onclick = () => {
      const sl = v.slots[v.slot];
      if (sl.pen === b.dataset.inkPen) return;
      sl.pen = b.dataset.inkPen;
      delete sl.brush;
      v.family = familyOf(sl.pen);
      choose(v);
    });
    root.querySelectorAll('[data-ink-size]').forEach(b => b.onclick = () => { v.slots[v.slot].size = Number(b.dataset.inkSize); choose(v); });
    $('inkUndo').onclick = () => undo(v);
    $('inkRedo').onclick = () => redo(v);
    const refresh = root.querySelector('#inkRefresh');
    if (refresh) refresh.onclick = () => {
      if (v.disposed || v.draw || v.lasso || v.drag) return;
      clearTimeout(v.pendingUndo); v.pendingUndo = 0;
      closePops(v);
      try { window.ChatteringInk.refreshScreen(); }
      catch { toastSafe('Use the tablet’s Refresh tile instead.'); }
    };
    root.querySelectorAll('[data-ink-paper]').forEach(b => b.onclick = () => setPaper(v, b.dataset.inkPaper));
    root.querySelectorAll('[data-ink-layout]').forEach(b => b.onclick = () => { closePops(v); setLayout(v, b.dataset.inkLayout); });
    $('inkZoomOut').onclick = () => zoomStep(v, 1 / ZOOM_STEP);
    $('inkZoomIn').onclick = () => zoomStep(v, ZOOM_STEP);
    $('inkZoomPct').onclick = () => zoomReset(v);
    $('inkFit').onclick = () => fitOrRecent(v);
    $('inkBackToInk').onclick = () => fitRecent(v, { user: true });
    $('inkFollow').onclick = () => toggleFollow(v);
    $('inkFinger').onclick = () => { v.finger = !v.finger; setPref('finger', v.finger ? '1' : '0'); paintTools(v); closePops(v); };
    if ($('inkHoverCursor')) $('inkHoverCursor').onclick = () => {
      v.localHover = !v.localHover;
      setPref('hoverCursor', v.localHover ? '1' : '0');
      if (!v.localHover && v.localCursor) { v.localCursor = null; paintLocalCursor(v); }
      syncNativeCursor(v);
      paintTools(v);
      closePops(v);
    };
    $('inkAddPage').onclick = () => { closePops(v); addPage(v); };
    $('inkPng').onclick = () => { closePops(v); downloadPage(v); };
    $('inkClearPage').onclick = () => { closePops(v); clearPage(v); };
    if ($('inkReadPage')) $('inkReadPage').onclick = () => { closePops(v); readInkAction(v, { mode: 'page' }); };
    if ($('inkTidyPage')) $('inkTidyPage').onclick = () => { closePops(v); tidyStrokesAction(v, { scope: 'page' }); };
    if ($('inkSemOpen')) $('inkSemOpen').onclick = () => { closePops(v); toggleSemPanel(v); };
    if ($('inkTextPill')) $('inkTextPill').onclick = () => toggleSemPanel(v);
    wireTidyAndSem(v);
    if ($('inkBeside')) $('inkBeside').onclick = () => { closePops(v); Pair.withConversation(v.ws); };
    if ($('inkToBeside')) $('inkToBeside').onclick = () => { closePops(v); fileWsToBeside(v.ws); };
    if ($('liveBrowse')) $('liveBrowse').onclick = () => liveFileBrowseFolder(v.ws);
    // A pop-up over the page closes at the first touch outside it, and that
    // touch draws nothing (as on a reMarkable: the pen lands, the menu goes).
    const outside = ev => {
      const open = v.root.querySelector('.ink-pop:not([hidden])');
      if (!open || v.disposed) return;
      if (open.contains(ev.target) || ev.target === v.connection || ev.target.closest?.('.ink-tools')) return;
      closePops(v);
      if (v.root.querySelector('.ink-stage')?.contains(ev.target)) { ev.preventDefault(); ev.stopPropagation(); }
    };
    window.addEventListener('pointerdown', outside, true);
    v.cleanups.push(() => window.removeEventListener('pointerdown', outside, true));
  }
  function pickSlot(v, i) {
    if (v.disposed) return;
    v.slot = i; saveSlots(v); applySlot(v);
    closePops(v);
    setTool(v, 'pen');
  }
  // A choice in the palette changes the slot in hand; the palette stays open
  // for the next choice (size after pen), and shows what the pen will do.
  function choose(v) {
    saveSlots(v); applySlot(v);
    if (v.tool !== 'pen') setTool(v, 'pen'); else paintTools(v);
  }
  function togglePop(v, id) {
    const el = $(id);
    const open = el && el.hidden;
    closePops(v);
    if (!open) return;
    el.hidden = false;
    invalidateStageCache(v);
    if (id === 'inkPageMenu') { $('inkPageBtn').setAttribute('aria-expanded', 'true'); paintPenMode(v); paintShareMode(v); }
    if (id === 'inkPalette') { v.family=familyOf(v.penId); paintPalette(v); el.scrollTop=0; }
    // The app's pen layer must not take the pen while a pop-up is over the page.
    native(v, false);
    syncNativeCursor(v);
  }
  function closePops(v) {
    let was = false;
    v.root.querySelectorAll('.ink-pop').forEach(p => { if (!p.hidden) was = true; p.hidden = true; });
    $('inkPageBtn')?.setAttribute('aria-expanded', 'false');
    if (was) invalidateStageCache(v);
    if (was && !v.disposed) { native(v, true); syncNativeCursor(v); }
    return was;
  }
  function paintPalette(v) {
    const pal = $('inkPalette');
    if (!pal || pal.hidden) return;
    const sl = v.slots[v.slot], pen = F.PENS[sl.pen];
    pal.querySelectorAll('[data-family]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.family===v.family)));
    pal.querySelectorAll('[data-ink-pen]').forEach(b => {
      const id = b.dataset.inkPen;
      b.hidden = familyOf(id)!==v.family;
      b.setAttribute('aria-pressed', String(id === sl.pen));
      const swatch = b.querySelector('svg'), sampleKey = id === sl.pen ? `${sl.size}:${sl.color}` : 'stock';
      if (swatch.dataset.sample !== sampleKey) {
        sampleSvg(swatch, id, Math.min(28,F.PENS[id].sizes[id === sl.pen ? sl.size : 2] * 1.2), id === sl.pen ? sl.color : '');
        swatch.dataset.sample = sampleKey;
      }
    });
    pal.querySelectorAll('[data-ink-size]').forEach(b => {
      const k = Number(b.dataset.inkSize);
      b.setAttribute('aria-pressed', String(k === sl.size));
      b.querySelector('circle').setAttribute('r', String(Math.min(10, 1.5 + k * 2)));
      b.title = pen.label + ', size ' + (k + 1) + ' of 5';
    });
    const box = pal.querySelector('.ink-colours');
    const choices=colourChoices(sl.pen);
    const recent=savedList('recentColours').filter(hexColour).slice(0,6).map(c=>({c,label:colourName({pen:sl.pen,color:c})}));
    const swatch=o=>{
      const shown = displayColour(o.c) || (sl.pen === 'highlighter' ? (einkDevice() ? HIGHLIGHT_EINK : HIGHLIGHT) : 'var(--ink-pen)');
      return `<button type="button" class="ink-colour" data-ink-colour="${o.c}" aria-pressed="${o.c===sl.color}" title="${e(o.label)} ${o.c}" aria-label="${e(o.label)}"><span style="background:${shown}"></span><small>${e(o.label)}</small></button>`;
    };
    box.innerHTML=choices.map(swatch).join('')+(recent.length?'<strong>Recent</strong>'+recent.map(swatch).join(''):'');
    box.querySelectorAll('[data-ink-colour]').forEach(b=>b.onclick=()=>chooseColour(v,b.dataset.inkColour));
    $('inkCustom').value=sl.color || (sl.pen==='highlighter'?HIGHLIGHT:'#000000');
    $('inkHex').value=sl.color; $('inkName').textContent=colourName(sl);
    $('inkPresets').innerHTML=savedPens().map((p,i)=>`<span><button type="button" data-preset="${i}">${e(p.name)}</button><button type="button" data-preset="${i}" data-remove aria-label="Remove ${e(p.name)}">×</button></span>`).join('');
    paintTuning(v);
  }
  function clearPage(v) {
    commitEdit(v);
    const i = visiblePage(v);
    const list = v.note.pages[i].strokes, texts = v.note.pages[i].texts;
    if (!list.length && !texts.length) return;
    const gone = list.slice();
    const items = gone.map((stroke, index) => ({ stroke, index })).reverse() // as the eraser records them: last first
      .concat(texts.map((text, index) => ({ text, index })).reverse());
    list.length = 0; texts.length = 0;
    if (gone.length) repaint(v, i, unionBox(gone));
    renderTexts(v, i);
    const op = { type: 'erase', page: i, items };
    commit(v, op);
    offerUndo(v, op);
  }
  // Which pen draws here, said plainly: the way to tell an app update took.
  function paintShareMode(v) {
    const s = v.sync, nativePen = nativeInk();
    const detail = $('inkShareMode'), toggle = $('inkWebPen');
    if (!detail || !toggle) return;
    toggle.hidden = !nativePen || v.bridgePreview || !v.live || v.ws.readOnly;
    toggle.textContent = v.webPen ? 'Use the fast tablet pen again' : 'Stream pen tip · slower on this tablet';
    const canStream = !nativePen || v.bridgePreview || v.webPen;
    const message = !v.live ? 'Save only. Reload Chattering on both screens to use live ink.'
      : !s?.ready ? 'No live connection yet. Finished marks are kept and retried.'
      : s.legacy ? 'Receiving whole saves. Reload Chattering on the writing device, not just the note.'
      : !s.screens ? 'Live on pen lift. Reload both screens after the server update for moving ink.'
      : s.screens === 1 ? 'Only this screen is connected. Open this note on the same server on the other screen, or reload it.'
      : `${s.screens} screens connected. ` + (!s.previews ? 'Reload the other screen to see the moving pen.' : canStream ? 'The other screen sees the pen as it moves.' : 'This app sends finished lines on lift. Update the app for the moving pen with fast tablet ink.');
    detail.textContent = message + (s?.lastAckMs != null ? ` Last round trip to the server: ${s.lastAckMs} ms.` : '');
  }
  function paintPenMode(v) {
    const el = $('inkPenMode');
    if (!el) return;
    if (v.webPen) { el.textContent = 'Pen drawn by the page for this visit'; return; }
    const n = nativeInk();
    let fast = false;
    try { fast = !!(n && typeof n.fastNib === 'function' && n.fastNib()); } catch {}
    el.textContent = !n ? (window.ChatteringInk && typeof window.ChatteringInk.setRegion !== 'function' ? 'Pen drawn by the page (an older app: update it for the fast pen)' : 'Pen drawn by the page')
      : fast ? 'Pen: the e-ink fast layer'
      : typeof n.fastNib === 'function' ? 'Pen drawn by the app (on e-ink, the fast layer starts with your first line)'
      : 'Pen drawn by the app';
  }
  function setTool(v, tool) {
    if (tool !== 'lasso') { clearSel(v); hidePasteBar(v); }
    v.tool = tool; v.root.dataset.tool = tool; paintTools(v);
    if (v.localCursor) {
      v.localCursor.tool = v.tool;
      v.localCursor.r = v.tool === 'eraser' ? eraseRadius(v) : v.width;
      paintLocalCursor(v);
    }
    if (!v.root.querySelector('.ink-pop:not([hidden])')) native(v, true);
  }
  function paintTools(v) {
    if (v.disposed) return;
    const canvasMode = isCanvas(v);
    let toolReset = false;
    if (!canvasMode && v.tool === 'pan') { v.tool = 'pen'; v.root.dataset.tool = 'pen'; toolReset = true; }
    v.root.querySelectorAll('[data-ink-tool]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.inkTool === v.tool)));
    v.root.querySelectorAll('[data-ink-slot]').forEach(b => {
      const i = Number(b.dataset.inkSlot), sl = v.slots[i], pen = F.PENS[sl.pen], on = v.tool === 'pen' && i === v.slot;
      b.setAttribute('aria-pressed', String(on));
      b.title = `${pen.label}, ${colourName(sl)}, size ${sl.size + 1} (${i + 1})` + (on ? ': tap again for pens, sizes and colours' : '');
      b.setAttribute('aria-label', b.title);
      if (!b.firstChild) b.innerHTML = '<svg class="ink-sample" viewBox="0 0 64 30" aria-hidden="true"></svg>';
      sampleSvg(b.firstChild, sl.pen, Math.min(9, pen.sizes[sl.size] * 0.75), sl.color);
      const name=b.querySelector('small') || b.appendChild(document.createElement('small'));
      name.hidden=!einkDevice(); name.textContent=colourName(sl);
    });
    paintPalette(v);
    v.root.querySelectorAll('[data-ink-paper]').forEach(b => b.setAttribute('aria-pressed', String(v.note && b.dataset.inkPaper === v.note.paper)));
    v.root.dataset.layout = canvasMode ? 'canvas' : 'pages';
    const panBtn = v.root.querySelector('[data-ink-tool="pan"]');
    if (panBtn) panBtn.hidden = !canvasMode;
    if (toolReset && !v.root.querySelector('.ink-pop:not([hidden])')) native(v, true);
    v.root.querySelectorAll('[data-ink-layout]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.inkLayout === (canvasMode ? 'canvas' : 'pages'))));
    if ($('inkAddPage')) $('inkAddPage').hidden = canvasMode;
    if ($('inkClearPage')) $('inkClearPage').textContent = canvasMode ? 'Clear canvas' : 'Clear this page';
    if ($('inkPng')) $('inkPng').textContent = canvasMode ? 'Download canvas as a picture' : 'Download this page as a picture';
    paintHud(v);
    const f = $('inkFinger'); if (f) { f.setAttribute('aria-pressed', String(v.finger)); f.textContent = v.finger ? 'Draw with a finger: on' : 'Draw with a finger: off'; }
    const hc = $('inkHoverCursor'); if (hc) { hc.setAttribute('aria-pressed', String(v.localHover)); hc.textContent = v.localHover ? 'Show pen hover on this screen: on' : 'Show pen hover on this screen: off'; }
    if ($('inkUndo')) $('inkUndo').disabled = v.ws.readOnly || !v.undo.length;
    if ($('inkRedo')) $('inkRedo').disabled = v.ws.readOnly || !v.redo.length;
  }
  function paintHud(v) {
    if (!v.hud || v.disposed) return;
    const show = isCanvas(v);
    const wasHidden = v.hud.hidden;
    if (wasHidden === show) v.hud.hidden = !show;
    if (!show) { if (!wasHidden) { invalidateStageCache(v); holesSoon(v); } return; }
    let sizeChanged = wasHidden;
    const pct = $('inkZoomPct');
    const zoomLabel = Math.round(v.cam.zoom * 100) + '%';
    if (pct && pct.textContent !== zoomLabel) pct.textContent = zoomLabel;
    const back = $('inkBackToInk');
    if (back) {
      const wantBack = !!v.note && !F.isBlankNote(v.note) && !viewportHasWriting(v);
      if (back.hidden === wantBack) { back.hidden = !wantBack; sizeChanged = true; }
    }
    const tp = $('inkTextPill');
    if (tp && v.note) {
      const p0 = v.note.pages[visiblePage(v)];
      const hasText = !!(p0 && (String(p0.text || '').trim() || p0.semantics));
      const stale = hasText && window.InkSemantics && p0.semantics ? !window.InkSemantics.isFresh(p0, visiblePage(v)) : false;
      if (tp.hidden === hasText) { tp.hidden = !hasText; sizeChanged = true; }
      const label = stale ? 'Text · stale' : 'Text';
      if (tp.textContent !== label) { tp.textContent = label; sizeChanged = true; }
      tp.dataset.stale = stale ? '1' : '0';
    }
    const fitBtn = $('inkFit');
    if (fitBtn) {
      const label = v.fitMode === 'all' && v.cam.zoom < 0.7 ? 'Latest' : 'Fit';
      if (fitBtn.textContent !== label) { fitBtn.textContent = label; sizeChanged = true; }
    }
    const fl = $('inkFollow');
    if (fl) {
      const hasPeers = v.peers.size > 0 || (v.sync?.screens || 0) > 1;
      if (fl.hidden === hasPeers) { fl.hidden = !hasPeers; sizeChanged = true; }
      const label = v.follow ? 'Following' : 'Follow';
      if (fl.textContent !== label) fl.textContent = label;
      if (fl.getAttribute('aria-pressed') !== String(v.follow)) fl.setAttribute('aria-pressed', String(v.follow));
    }
    if (sizeChanged) { invalidateStageCache(v); holesSoon(v); }
  }

  // ---- pages on screen ----
  // A page is three layers: the paper and anything the file adds (an SVG,
  // drawn once, never touched while writing), the ink (a canvas holding the
  // finished strokes, painted one stroke at a time), and the page number.
  // Only pages near the screen keep a canvas; the others give their memory
  // back and are painted again when they come near.
  function ensureTrail(v) {
    const pages = v.note.pages;
    if (!pages.length) pages.push(F.blankPage());
    if (isCanvas(v)) return;
    if (!F.isBlankPage(pages[pages.length - 1])) pages.push(F.blankPage());
  }
  function pageWidth(v) {
    const avail = v.scroll.clientWidth || v.root.clientWidth || 800;
    const pad = avail < 560 ? 6 : 24;
    return Math.max(160, Math.min(avail - pad * 2, 900));
  }
  const dprOf = () => Math.min(window.devicePixelRatio || 1, 2);
  function layout(v) {
    invalidateStageCache(v);
    if (isCanvas(v)) {
      v.scale = v.cam.zoom;
      setMinR(v);
      clearCorner(v);
      sizeLive(v);
      sizeBoard(v);
      scheduleComposite(v);
      if (v.sel) showSel(v);
      placeEdit(v);
      if (v.pasteBar && v.pasteWorld) placePasteBar(v);
      return;
    }
    const w = Math.round(pageWidth(v));
    const changed = w !== v.pageW;
    v.pageW = w;
    v.scale = w / F.PAGE_W;
    setMinR(v);
    v.pagesEl.style.setProperty('--ink-page-w', w + 'px');
    v.pagesEl.style.setProperty('--ink-page-h', Math.round(w * F.PAGE_H / F.PAGE_W) + 'px');
    clearCorner(v);
    sizeLive(v);
    if (changed) for (let i = 0; i < v.pages.length; i++) if (v.pages[i]?.backed) back(v, i);
    if (changed && v.remoteCursors.size) renderCursors(v);
    if (changed && v.sel) showSel(v);
    if (changed) placeEdit(v);
  }
  // The app's ▤ button floats over the window's top-right corner: when the
  // note's header reaches that corner, its tools keep clear of it.
  function clearCorner(v) {
    const head = v.root.querySelector('.ink-head'), btn = document.getElementById('filesToggle');
    if (!head) return;
    let on = false;
    if (btn && getComputedStyle(btn).display !== 'none') {
      const a = head.getBoundingClientRect(), b = btn.getBoundingClientRect();
      on = b.width > 0 && b.left < a.right && b.right > a.left && b.top < a.bottom && b.bottom > a.top;
    }
    if (head.classList.contains('ink-clear-corner') !== on) head.classList.toggle('ink-clear-corner', on);
  }
  // The live layers cover the stage. Their context asks for low latency
  // (desynchronized): where the browser can, it draws straight to the screen
  // without waiting for the next composited frame, as Android's front-buffer
  // canvas does.
  function sizeLive(v) {
    const r = v.scroll.getBoundingClientRect(), dpr = dprOf();
    for (const c of [v.canvas, v.predict]) {
      const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
      if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
      c.style.width = r.width + 'px'; c.style.height = r.height + 'px';
    }
    v.ctx ||= v.canvas.getContext('2d', { desynchronized: true });
    v.pctx ||= v.predict.getContext('2d', { desynchronized: true });
    v.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    v.pctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    v.liveDirty = false; v.tail = null;
  }
  function renderAll(v) {
    clearWet(v);
    for (const layer of v.pageCursorLayers.values()) layer.canvas.remove();
    v.pageCursorLayers.clear();
    v.sel = null;
    v.observer?.disconnect();
    // Text being typed stays where it is, focused, across a redraw (another
    // device's writing merged in): its box moves to the new page.
    const E = v.edit, had = !!E && document.activeElement === E.ta;
    if (E) { E.moving = true; if (!v.note.pages[E.page]) E.page = v.note.pages.length - 1; }
    v.pagesEl.replaceChildren();
    v.pages = [];
    if (isCanvas(v)) {
      const page = v.note.pages[0] || (v.note.pages[0] = F.blankPage());
      const wrap = document.createElement('div');
      wrap.className = 'ink-canvas-wrap';
      wrap.dataset.page = '0';
      const camLayer = document.createElement('div');
      camLayer.className = 'ink-cam-layer';
      const board = document.createElement('canvas');
      board.className = 'ink-board';
      const svg = document.createElementNS(SVGNS, 'svg');
      svg.setAttribute('class', 'ink-canvas-svg');
      svg.setAttribute('preserveAspectRatio', 'none');
      const extra = document.createElementNS(SVGNS, 'g'); extra.setAttribute('class', 'ink-extra');
      for (const node of page.extra) { const n = safeSvg(node, v.ws.path); if (n) extra.appendChild(n); }
      const typed = document.createElementNS(SVGNS, 'g'); typed.setAttribute('class', 'ink-typed');
      svg.append(extra, typed);
      camLayer.append(board, svg);
      const remoteBoard = document.createElement('canvas');
      remoteBoard.className = 'ink-remote-board';
      remoteBoard.setAttribute('aria-hidden', 'true');
      wrap.append(camLayer, remoteBoard);
      v.pagesEl.appendChild(wrap);
      v.canvasWrap = wrap; v.camLayer = camLayer; v.board = board; v.boardCtx = board.getContext('2d');
      v.canvasSvg = svg; v.remoteBoard = remoteBoard; v.remoteCtx = wetContext(remoteBoard);
      v.gpuZoom = null;
      v.pages = [{ el: wrap, canvas: board, ctx: v.boardCtx, backed: true, typed, extra }];
      v.scale = v.cam.zoom;
      setMinR(v);
      sizeBoard(v);
      gridRebuild(v);
      tileReset(v, v.cam.zoom);
      renderTexts(v, 0);
      scheduleComposite(v);
    } else {
      v.canvasWrap = v.camLayer = v.board = v.boardCtx = v.canvasSvg = v.remoteBoard = v.remoteCtx = v.gpuZoom = null;
      v.tiles.clear(); v.emptyTiles.clear(); v.grid.clear();
      v.note.pages.forEach((page, i) => v.pagesEl.appendChild(pageEl(v, page, i)));
    }
    if (E) { v.pages[isCanvas(v) ? 0 : E.page].el.appendChild(E.ta); placeEdit(v); if (had) E.ta.focus({ preventScroll: true }); E.moving = false; }
    paintTools(v);
    paintEmpty(v);
    if (v.proposal) paintDrawing(v);
  }
  // Install a remote edit without rebuilding the note, scrolling it, taking
  // focus, or touching the pen's wet layer. A normal line costs one fill.
  function showRemote(v, next, page) {
    if (v.disposed) return;
    const prevLayout = v.note.layout || F.DEFAULT_LAYOUT, nextLayout = next.layout || F.DEFAULT_LAYOUT;
    if (prevLayout !== nextLayout) {
      v.note = InkChanges.copy(next);
      ensureTrail(v);
      layout(v);
      renderAll(v);
      if (isCanvas(v) && !F.isBlankNote(v.note)) fitCanvas(v, { maxZoom: 1, user: false });
      showTitle(v);
      return;
    }
    const all = page == null, paper = v.note.paper !== next.paper;
    const title = v.note.title !== next.title;
    Object.assign(v.note, { title: next.title, paper: next.paper, layout: nextLayout, rest: next.rest, created: next.created });
    const from = all ? 0 : page, end = all ? Math.max(v.note.pages.length, next.pages.length) : page + 1;
    while (v.note.pages.length < end) v.note.pages.push(F.blankPage());
    for (let i = from; i < end; i++) {
      const a = v.note.pages[i], b = next.pages[i] || F.blankPage();
      const sel = v.sel;
      if (sel?.page === i && (sel.list.some(s => !b.strokes.includes(s)) || sel.tlist.some(t => !b.texts.includes(t)))) clearSel(v);
      v.note.pages[i] = InkChanges.copyPage(b);
      const pg = v.pages[i];
      if (!pg) continue;
      if (all && JSON.stringify(a.extra) !== JSON.stringify(b.extra)) {
        const layer = pg.el.querySelector('.ink-extra');
        if (layer) layer.replaceChildren(...b.extra.map(n => safeSvg(n, v.ws.path)).filter(Boolean));
      }
      if (a.texts.length !== b.texts.length || a.texts.some((t, k) => b.texts[k] !== t)) renderTexts(v, i);
      if (!pg.backed) continue;
      let k = 0;
      while (k < a.strokes.length && a.strokes[k] === b.strokes[k]) k++;
      if (k === a.strokes.length && k === b.strokes.length) continue;
      if (pg.slicing) { back(v, i, { slices: true }); continue; }
      if (k === a.strokes.length) {
        for (; k < b.strokes.length; k++) paintStroke(v, i, b.strokes[k]);
      } else {
        const old = new Set(a.strokes), now = new Set(b.strokes);
        const diff = a.strokes.filter(s => !now.has(s)).concat(b.strokes.filter(s => !old.has(s)));
        if (diff.length) repaint(v, i, unionBox(diff)); else if (!isCanvas(v)) back(v, i);
      }
    }
    if (title) showTitle(v);
    if (v.semOpen) paintSemPanel(v);
    if (isCanvas(v)) paintHud(v);
    if (paper) {
      if (isCanvas(v)) scheduleComposite(v);
      else for (const pg of v.pages) pg.el.querySelector('.ink-paper').replaceWith(paperEl(next.paper));
      paintTools(v);
    }
    ensureTrail(v);
    if (!isCanvas(v)) {
      while (v.pages.length < v.note.pages.length) {
        const i = v.pages.length;
        v.pagesEl.appendChild(pageEl(v, v.note.pages[i], i));
      }
    }
    paintEmpty(v);
  }
  function pageEl(v, page, i) {
    const el = document.createElement('div');
    el.className = 'ink-page';
    el.dataset.page = String(i);
    const svg = document.createElementNS(SVGNS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${F.PAGE_W} ${F.PAGE_H}`);
    svg.setAttribute('class', 'ink-sheet');
    svg.setAttribute('aria-label', 'Page ' + (i + 1));
    svg.appendChild(paperEl(v.note.paper));
    const extra = document.createElementNS(SVGNS, 'g'); extra.setAttribute('class', 'ink-extra');
    for (const node of page.extra) { const n = safeSvg(node, v.ws.path); if (n) extra.appendChild(n); }
    svg.appendChild(extra);
    // Typed text, under the ink as on paper (a pen circles a typed word).
    const typed = document.createElementNS(SVGNS, 'g'); typed.setAttribute('class', 'ink-typed');
    svg.appendChild(typed);
    const canvas = document.createElement('canvas');
    canvas.className = 'ink-layer';
    canvas.width = canvas.height = 0;
    const no = document.createElement('span'); no.className = 'ink-page-no'; no.textContent = String(i + 1);
    el.append(svg, canvas, no);
    v.pages[i] = { el, canvas, ctx: null, backed: false, typed };
    renderTexts(v, i);
    observe(v, el);
    return el;
  }
  function observe(v, el) {
    if (!('IntersectionObserver' in window)) { back(v, Number(el.dataset.page)); return; }
    v.observer ||= new IntersectionObserver(entries => {
      for (const en of entries) {
        const i = Number(en.target.dataset.page);
        if (!v.pages[i] || v.disposed) continue;
        if (en.isIntersecting) { if (!v.pages[i].backed) back(v, i, { slices: !onScreen(v, i) }); }
        else if (v.pages[i].backed) unback(v, i);
      }
    }, { root: v.scroll, rootMargin: '150% 0px' });
    v.observer.observe(el);
  }
  function onScreen(v, i) {
    const r = v.pages[i].el.getBoundingClientRect(), s = v.scroll.getBoundingClientRect();
    return r.bottom > s.top && r.top < s.bottom;
  }
  // Give a page its canvas and paint every stroke on it. A page on screen
  // is painted at once; one coming near is painted a few milliseconds at a
  // time between frames, so scrolling and the pen never wait for it.
  function back(v, i, { slices = false } = {}) {
    const pg = v.pages[i];
    if (!pg) return;
    const dpr = dprOf();
    const w = Math.round(v.pageW * dpr), h = Math.round(v.pageW * F.PAGE_H / F.PAGE_W * dpr);
    if (pg.canvas.width !== w || pg.canvas.height !== h) { pg.canvas.width = w; pg.canvas.height = h; }
    pg.ctx = pg.canvas.getContext('2d');
    pg.ctx.setTransform(w / F.PAGE_W, 0, 0, w / F.PAGE_W, 0, 0);
    pg.ctx.clearRect(0, 0, F.PAGE_W, F.PAGE_H);
    pg.backed = true;
    const gen = pg.gen = (pg.gen || 0) + 1;
    const list = v.note.pages[i].strokes.slice();
    pg.slicing = false;
    if (!slices) { for (const s of list) paintStroke(v, i, s); return; }
    let k = 0;
    pg.slicing = true;
    const step = () => {
      if (v.disposed || pg.gen !== gen || !pg.backed) return;
      const until = performance.now() + 5;
      while (k < list.length && performance.now() < until) paintStroke(v, i, list[k++]);
      if (k < list.length) setTimeout(step, 0); else pg.slicing = false;
    };
    step();
  }
  function unback(v, i) {
    const pg = v.pages[i];
    pg.gen = (pg.gen || 0) + 1;
    pg.canvas.width = pg.canvas.height = 0;
    pg.ctx = null; pg.backed = false;
  }
  // A stroke's shape, built once (page units) and kept with it.
  const shapes = new WeakMap();
  // Never thinner than the screen shows cleanly: on e-ink a line under two
  // device pixels breaks into grey dots.
  let minR = 0.3;
  // Quantise minR to power-of-two zoom tiers in canvas mode so smooth zoom
  // reuses cached Path2D shapes instead of re-tessellating every stroke.
  function setMinR(v) {
    const eff = isCanvas(v) ? Math.pow(2, Math.round(Math.log2(Math.max(0.0625, v.scale)))) : Math.max(0.05, v.scale);
    minR = (einkNow() ? 0.8 : 0.5) / eff;
  }
  function shapeOf(s) {
    let e = shapes.get(s);
    if (!e || e.minR !== minR) { e = { minR, path: F.trace(new Path2D(), s, { minR }) }; shapes.set(s, e); }
    return e.path;
  }
  // A draft is a view, never part of v.note, undo, export, or an outgoing
  // edit. The camera SVG already has exactly the right world transform.
  function paintDrawing(v) {
    const old = v.proposalHidden;
    v.proposalHidden = null;
    v.proposalLayer?.remove();
    v.proposalLayer = null;
    const draft = v.proposal;
    const bar = v.root.querySelector('.ink-drawing-bar');
    bar.hidden = !draft;
    bar.querySelector('[data-drawing=compare]').setAttribute('aria-pressed', String(!!v.compareOriginal));
    bar.querySelector('[data-drawing=find]').textContent = draft?.transient ? 'Drawing…' : 'Draft';
    bar.querySelector('[data-drawing=apply]').disabled = !!v.compareOriginal || !!draft?.transient;
    if (draft && !v.compareOriginal && v.pages[draft.page]) {
      const layer = document.createElementNS(SVGNS, isCanvas(v) ? 'g' : 'svg');
      layer.setAttribute('class', 'ink-drawing-preview');
      layer.setAttribute('fill', 'none');
      layer.setAttribute('stroke-linecap', 'round');
      layer.setAttribute('stroke-linejoin', 'round');
      if (!isCanvas(v)) layer.setAttribute('viewBox', `0 0 ${F.PAGE_W} ${F.PAGE_H}`);
      const keys = new Set(draft.remove);
      const strokes = v.note.pages[draft.page].strokes.filter(s => keys.has(F.strokeKey(s, draft.page)));
      v.proposalHidden = { page: draft.page, strokes: new Set(strokes) };
      for (const s of draft.add) {
        const group = document.createElementNS(SVGNS, 'g');
        group.setAttribute('data-preview-mark', '');
        const color = displayColour(s.color) || (s.pen === 'highlighter' ? highlightColor(v) : 'var(--ink-pen)');
        // Keep streamed fragments cheap. Show the complete material before
        // enabling Keep. Never set innerHTML from a tool or a note.
        const layers = media && !draft.transient ? media.layers(s) : [
          { d: F.pathData(s.pts), width: s.w, alpha: F.appearance(s).opacity * (s.pen==='highlighter' ? .4 : 1) }
        ];
        for (const {d,width,alpha} of layers) {
          const p = document.createElementNS(SVGNS, 'path');
          p.setAttribute('d', d);
          p.setAttribute(width ? 'stroke' : 'fill', color);
          if (width) p.setAttribute('stroke-width', width);
          p.setAttribute('opacity', alpha);
          group.appendChild(p);
        }
        layer.appendChild(group);
      }
      (v.canvasSvg || v.pages[draft.page].el).appendChild(layer);
      v.proposalLayer = layer;
    }
    for (const hidden of [old, v.proposalHidden]) {
      if (hidden?.strokes.size && v.pages[hidden.page]) repaint(v, hidden.page, unionBox([...hidden.strokes]), { keepGrid: true });
    }
    holesSoon(v, 0);
  }
  function drawingMessage(v, m) {
    if (v.disposed) return;
    const undo = v.root.querySelector('#inkUndoDrawing');
    if (m?.type === 'drawingSaved') {
      v.drawingUndo = m.undo;
      undo.hidden = !m.undo;
      return;
    }
    if (!m) { undo.hidden = true; v.drawingUndo = null; }
    if (m?.type === 'drawingOff' && m.id !== v.proposal?.id) return;
    if (!v.proposal || !m || m.type !== 'drawing') v.compareOriginal = false;
    v.proposal = m?.type === 'drawing' ? m : null;
    paintDrawing(v);
  }
  function wireDrawing(v, path) {
    const bar = v.root.querySelector('.ink-drawing-bar');
    const submit = async body => {
      try { await postJson('/api/ink/drawing', { path, ...body }); }
      catch (e) { toastSafe(e.message || 'Could not update the drawing'); }
    };
    v.root.querySelector('#inkUndoDrawing').onclick = () => {
      closePops(v);
      if (v.drawingUndo) submit({ op: 'undo', undo: v.drawingUndo });
    };
    bar.onclick = event => {
      const action = event.target.closest('button')?.dataset.drawing, draft = v.proposal;
      if (!action || !draft) return;
      if (action === 'compare') { v.compareOriginal = !v.compareOriginal; paintDrawing(v); }
      else if (action === 'find') {
        if (!isCanvas(v)) v.pages[draft.page]?.el.scrollIntoView({ block: 'nearest' });
        else fitCanvas(v, { bounds: F.contentBounds({ strokes: draft.add }) });
      } else submit({ op: action, draft: draft.id, stop: draft.stop });
    };
  }
  const selected = (v, i, s) => !!((v.sel && v.sel.page === i && v.sel.set.has(s)) ||
    (v.proposalHidden?.page === i && v.proposalHidden.strokes.has(s)));
  function paintStroke(v, i, s) {
    if (isCanvas(v)) {
      if (selected(v, 0, s)) return;
      gridAdd(v, s);
      tilePaintStroke(v, s);
      scheduleComposite(v);
      return;
    }
    const pg = v.pages[i];
    if (!pg || !pg.backed || selected(v, i, s)) return;
    fillStroke(v, pg.ctx, s);
  }
  // One stroke, one fill, as its pen looks:
  //   ink        solid;
  //   grain      a pencil: the colour through a paper grain, at the
  //              darkness of how hard it was pressed;
  //   highlight  pale, multiplied into the page, so the writing under it
  //              stays black (on dark paper: a see-through band).
  // look: { ink, light, highlight } to draw for paper whatever the theme
  // (a picture of the page).
  // One cached set of vector contours per immutable stroke, independent
  // of zoom, device pixel ratio, theme and which tile is being painted.
  const mediaPaths = new WeakMap();
  function paintMaterial(c, s, color, full, light) {
    const scale = full ? 1 : Math.abs(c.getTransform().a);
    const detail = !full && (scale < .55 || scale*s.w < 1.25) ? 0 : 1;
    const floor = full ? .3 : Math.max(.3,minR);
    let cached = mediaPaths.get(s);
    if (!cached || cached.detail !== detail || cached.floor !== floor) {
      const marks = media ? media.layers(s,{detail,minR:floor}) : F.leadLayers(s);
      const paths = marks.map(({d,alpha,width}) => ({path:new Path2D(d),alpha,width}));
      cached = {detail,floor,paths};
      mediaPaths.set(s,cached);
    }
    const layers=cached.paths;
    c.save();
    if (s.pen==='highlighter' && light) c.globalCompositeOperation='multiply';
    c.fillStyle = c.strokeStyle = color;
    c.lineCap = c.lineJoin = 'round';
    for (const { path,alpha,width } of layers) {
      c.globalAlpha = alpha;
      if (width) { c.lineWidth=width; c.stroke(path); }
      else c.fill(path);
    }
    c.restore();
  }
  function fillStroke(v, c, s, look = null, full = false) {
    const pen = F.penOf(s), kind = pen.fill;
    const ink = look ? look.ink : inkColor(v);
    const color = look ? s.color : displayColour(s.color);
    if (media || F.isLead(pen)) {
      const fill = color || (kind === 'highlight' ? (look?.highlight || highlightColor(v)) : ink);
      return paintMaterial(c,s,fill,full || !!look,kind==='highlight' && (look ? look.light : lightPaper(v)));
    }
    const { opacity, grain: amount } = F.appearance(s);
    const shape = look ? F.trace(new Path2D(), s, { minR: .3 }) : shapeOf(s);
    if (kind === 'ink' && opacity === 1) { c.fillStyle = color || ink; c.fill(shape, 'nonzero'); return; }
    c.save();
    c.globalAlpha = opacity;
    if (kind === 'grain') {
      c.globalAlpha *= Math.min(1, .62 + .5 * F.medianPressure(s));
      c.fillStyle = amount ? grain(c, color || ink, amount, pen.texture) : color || ink;
    } else if (kind === 'highlight') {
      c.fillStyle = color || (look ? look.highlight : highlightColor(v));
      if (look ? look.light : lightPaper(v)) c.globalCompositeOperation = 'multiply'; else c.globalAlpha *= .4;
    } else c.fillStyle = color || ink;
    c.fill(shape, 'nonzero');
    c.restore();
  }
  function highlightColor(v) { return einkNow() ? HIGHLIGHT_EINK : HIGHLIGHT; }
  // Is the paper light (multiply a highlighter into it) or dark? The
  // paper's colour as the browser paints it, read back from one pixel:
  // right for any way a theme writes a colour.
  function lightPaper(v) {
    if (v.light == null) {
      const probe = document.createElement('div');
      probe.style.cssText = 'position:absolute;width:1px;height:1px;background:var(--ink-paper)';
      v.root.appendChild(probe);
      const bg = getComputedStyle(probe).backgroundColor;
      probe.remove();
      const c = document.createElement('canvas'); c.width = c.height = 1;
      const x = c.getContext('2d', { willReadFrequently: true });
      x.fillStyle = '#ffffff'; x.fillRect(0, 0, 1, 1); x.fillStyle = bg; x.fillRect(0, 0, 1, 1);
      const [r, g, bl] = x.getImageData(0, 0, 1, 1).data;
      v.light = 0.2126 * r + 0.7152 * g + 0.0722 * bl > 140;
    }
    return v.light;
  }
  // A pencil's grain: a fixed tile of specks, one per device pixel, the
  // same on every repaint (a seeded noise), so a line never shimmers.
  const grains = new WeakMap();
  function grain(c, color, amount, texture = 'pencil') {
    const k = Math.abs(c.getTransform().a) || 1;
    let byCtx = grains.get(c);
    if (!byCtx) grains.set(c, byCtx = new Map());
    const key = [color, k.toFixed(3), amount, texture].join('|');
    let pat = byCtx.get(key);
    if (pat) return pat;
    const N = 64, tile = document.createElement('canvas');
    tile.width = tile.height = N;
    const t = tile.getContext('2d');
    t.fillStyle = color; t.fillRect(0, 0, N, N);
    const img = t.getImageData(0, 0, N, N);
    let seed = 0x9e3779b9;
    const rnd = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 4294967296; };
    const noise = Float32Array.from({length:N*N}, rnd);
    for (let i = 0; i < noise.length; i++) {
      const x=i%N, y=Math.floor(i/N);
      let r=noise[i];
      if (texture==='bristle') r=.82*noise[y]+.18*r;
      else if (texture==='wax') r=.6*noise[(y>>1)*N+(x>>1)]+.4*r;
      else if (texture==='charcoal') r=.55*noise[(y>>2)*N+(x>>2)]+.45*r;
      else if (texture==='pastel') r=Math.sqrt(r);
      img.data[i*4+3] = r < .4*amount ? 0 : Math.round(255*(1-Math.min(1,1.6*amount)*(1-r)));
    }
    t.putImageData(img, 0, 0);
    pat = c.createPattern(tile, 'repeat');
    try { pat.setTransform(new DOMMatrix([1 / k, 0, 0, 1 / k, 0, 0])); } catch {}
    if (byCtx.size >= 32) byCtx.delete(byCtx.keys().next().value);
    byCtx.set(key, pat);
    return pat;
  }
  function boxOf(s) { return s.box || (s.box = F.bounds(s)); }
  // Paint again only where something changed (an erased line, an undo).
  function repaint(v, i, box, { keepGrid = false } = {}) {
    if (isCanvas(v)) {
      if (!keepGrid) gridRebuild(v);
      if (box && Number.isFinite(box.x0)) tileInvalidateBox(v, box.x0 - 20, box.y0 - 20, box.x1 + 20, box.y1 + 20);
      else tileReset(v, v.tileZoom);
      scheduleComposite(v);
      return;
    }
    const pg = v.pages[i];
    if (!pg || !pg.backed) return;
    if (pg.slicing) return back(v, i, { slices: true }); // still being painted: start over from the page as it is
    const pad = 12, x0 = box.x0 - pad, y0 = box.y0 - pad, x1 = box.x1 + pad, y1 = box.y1 + pad;
    const c = pg.ctx;
    c.save();
    c.beginPath(); c.rect(x0, y0, x1 - x0, y1 - y0); c.clip();
    c.clearRect(x0, y0, x1 - x0, y1 - y0);
    for (const s of v.note.pages[i].strokes) {
      const b = boxOf(s), edge = Math.max(10, F.strokePad(s));
      if (b.x1 + edge < x0 || b.x0 - edge > x1 || b.y1 + edge < y0 || b.y0 - edge > y1) continue;
      if (selected(v, i, s)) continue;
      fillStroke(v, c, s);
    }
    c.restore();
  }

  // ---- infinite canvas engine (spatial grid, tiled cache, camera, follow) ----
  function strokeBoxPad(s) {
    const b = boxOf(s), p = Math.max(8, F.strokePad(s) * 1.5);
    return [b.x0 - p, b.y0 - p, b.x1 + p, b.y1 + p];
  }
  function gridAdd(v, s) {
    if (s._ord == null) s._ord = ++v.strokeOrd;
    const [x0, y0, x1, y1] = strokeBoxPad(s);
    const gx0 = Math.floor(x0 / CELL), gx1 = Math.floor(x1 / CELL);
    const gy0 = Math.floor(y0 / CELL), gy1 = Math.floor(y1 / CELL);
    for (let gy = gy0; gy <= gy1; gy++) for (let gx = gx0; gx <= gx1; gx++) {
      const k = gx + ',' + gy;
      let set = v.grid.get(k);
      if (!set) v.grid.set(k, set = new Set());
      set.add(s);
    }
  }
  function gridRemove(v, s) {
    const [x0, y0, x1, y1] = strokeBoxPad(s);
    const gx0 = Math.floor(x0 / CELL), gx1 = Math.floor(x1 / CELL);
    const gy0 = Math.floor(y0 / CELL), gy1 = Math.floor(y1 / CELL);
    for (let gy = gy0; gy <= gy1; gy++) for (let gx = gx0; gx <= gx1; gx++) {
      const k = gx + ',' + gy, set = v.grid.get(k);
      if (set) { set.delete(s); if (!set.size) v.grid.delete(k); }
    }
  }
  function gridRebuild(v) {
    v.grid.clear();
    v.strokeOrd = 0;
    const list = (v.note && v.note.pages[0] && v.note.pages[0].strokes) || [];
    for (let i = 0; i < list.length; i++) { list[i]._ord = ++v.strokeOrd; gridAdd(v, list[i]); }
  }
  function gridQuery(v, x0, y0, x1, y1) {
    const out = [], gen = ++v.qgen;
    const gx0 = Math.floor(x0 / CELL), gx1 = Math.floor(x1 / CELL);
    const gy0 = Math.floor(y0 / CELL), gy1 = Math.floor(y1 / CELL);
    for (let gy = gy0; gy <= gy1; gy++) for (let gx = gx0; gx <= gx1; gx++) {
      const set = v.grid.get(gx + ',' + gy);
      if (!set) continue;
      for (const s of set) {
        if (s._qgen === gen) continue;
        s._qgen = gen;
        const b = boxOf(s), p = Math.max(8, F.strokePad(s) * 1.5);
        if (b.x1 + p < x0 || b.x0 - p > x1 || b.y1 + p < y0 || b.y0 - p > y1) continue;
        out.push(s);
      }
    }
    if (out.length > 1) out.sort((a, b) => (a._ord || 0) - (b._ord || 0));
    return out;
  }
  function tileReset(v, z) {
    v.tiles.clear();
    v.emptyTiles.clear();
    v.tileZoom = z || v.cam.zoom || 1;
  }
  function tileInvalidateBox(v, x0, y0, x1, y1) {
    const tw = TILE_CSS / v.tileZoom;
    const tx0 = Math.floor(x0 / tw), tx1 = Math.floor(x1 / tw);
    const ty0 = Math.floor(y0 / tw), ty1 = Math.floor(y1 / tw);
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
      const k = tx + ',' + ty;
      v.tiles.delete(k);
      v.emptyTiles.delete(k);
    }
  }
  function tilePaintStroke(v, s) {
    const [x0, y0, x1, y1] = strokeBoxPad(s);
    const tw = TILE_CSS / v.tileZoom;
    const tx0 = Math.floor(x0 / tw), tx1 = Math.floor(x1 / tw);
    const ty0 = Math.floor(y0 / tw), ty1 = Math.floor(y1 / tw);
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
      const k = tx + ',' + ty;
      v.emptyTiles.delete(k);
      const tile = v.tiles.get(k);
      if (tile) fillStroke(v, tile.ctx, s);
    }
  }
  function tileEnsure(v, tx, ty) {
    const k = tx + ',' + ty;
    if (v.emptyTiles.has(k)) return null;
    const hit = v.tiles.get(k);
    if (hit) { v.tiles.delete(k); v.tiles.set(k, hit); return hit; }
    const z = v.tileZoom, tw = TILE_CSS / z, wx = tx * tw, wy = ty * tw;
    const pad = 16 / z;
    const strokes = gridQuery(v, wx - pad, wy - pad, wx + tw + pad, wy + tw + pad);
    let any = false;
    for (const s of strokes) if (!selected(v, 0, s)) { any = true; break; }
    if (!any) { v.emptyTiles.add(k); return null; }
    const dpr = dprOf(), px = Math.round(TILE_CSS * dpr);
    const canvas = document.createElement('canvas');
    canvas.width = px; canvas.height = px;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(z * dpr, 0, 0, z * dpr, -wx * z * dpr, -wy * z * dpr);
    for (const s of strokes) if (!selected(v, 0, s)) fillStroke(v, ctx, s);
    const tile = { canvas, ctx, tx, ty, wx, wy, worldSize: tw };
    v.tiles.set(k, tile);
    while (v.tiles.size > MAX_TILES) v.tiles.delete(v.tiles.keys().next().value);
    return tile;
  }
  function sizeBoard(v) {
    if (!v.board) return;
    invalidateStageCache(v);
    clearGpuZoom(v);
    const r = v.scroll.getBoundingClientRect(), dpr = dprOf();
    const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
    for (const c of [v.board, v.remoteBoard]) {
      if (!c) continue;
      if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    }
    v.boardW = r.width; v.boardH = r.height;
    if (v.wetCanvas.size) renderRemoteBoard(v);
    if (v.remoteCursors.size) renderCursors(v);
  }
  function paperColors(v) {
    const key = (document.documentElement.dataset.theme || '') + '|' + (document.documentElement.dataset.themeMode || '');
    if (!v.paperCss || v.paperCss.key !== key) {
      const cs = getComputedStyle(v.root);
      v.paperCss = { key, bg: cs.getPropertyValue('--ink-paper').trim() || '#ffffff', rule: cs.getPropertyValue('--ink-rule').trim() || '#9a9a9a' };
    }
    return v.paperCss;
  }
  // Smoothly multi-scale, calm infinite paper:
  //   - color/greyscale screens fade minor tiers gently into major tiers (zero
  //     pop when zooming across scales);
  //   - binary e-ink draws airy stippled rules / 1px dots so paper never fights
  //     black handwriting;
  //   - a subtle origin (+) anchor shows world (0,0) when near the center.
  function drawPaper(v, ctx, w, h) {
    const { bg, rule } = paperColors(v);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
    const paper = v.note.paper;
    if (paper === 'blank') return;
    const { x: cx, y: cy, zoom } = v.cam;
    const x0 = cx, y0 = cy, x1 = cx + w / zoom, y1 = cy + h / zoom;
    const eink = einkNow();
    ctx.save();
    if (paper === 'grid') {
      let minor = 40;
      while (minor * zoom < 16) minor *= 5;
      while (minor * zoom >= 80 && minor > 8) minor /= 5;
      const major = minor * 5;
      const minorPx = minor * zoom;
      const drawGrid = (step, alpha, dash) => {
        if (alpha <= 0.02) return;
        ctx.save();
        ctx.strokeStyle = rule;
        ctx.lineWidth = 1;
        ctx.globalAlpha = eink ? 1 : alpha;
        if (dash) ctx.setLineDash(dash);
        ctx.beginPath();
        for (let wx = Math.floor(x0 / step) * step; wx <= x1; wx += step) {
          const sx = Math.round((wx - cx) * zoom) + 0.5;
          ctx.moveTo(sx, 0); ctx.lineTo(sx, h);
        }
        for (let wy = Math.floor(y0 / step) * step; wy <= y1; wy += step) {
          const sy = Math.round((wy - cy) * zoom) + 0.5;
          ctx.moveTo(0, sy); ctx.lineTo(w, sy);
        }
        ctx.stroke();
        ctx.restore();
      };
      if (eink) {
        if (minorPx >= 30) drawGrid(minor, 1, [1.5, 6.5]);
        drawGrid(major, 1, [2, 4]);
      } else {
        drawGrid(minor, clamp((minorPx - 16) / 36, 0, 1) * 0.45, null);
        drawGrid(major, 0.9, null);
      }
    } else if (paper === 'dots') {
      let minor = 40;
      while (minor * zoom < 18) minor *= 5;
      while (minor * zoom >= 90 && minor > 8) minor /= 5;
      const major = minor * 5;
      const minorPx = minor * zoom;
      const drawDots = (step, rad, alpha) => {
        if (alpha <= 0.02) return;
        ctx.save();
        ctx.fillStyle = rule;
        ctx.globalAlpha = eink ? 1 : alpha;
        ctx.beginPath();
        for (let wy = Math.floor(y0 / step) * step; wy <= y1; wy += step) {
          const sy = (wy - cy) * zoom;
          for (let wx = Math.floor(x0 / step) * step; wx <= x1; wx += step) {
            const sx = (wx - cx) * zoom;
            ctx.moveTo(sx + rad, sy);
            ctx.arc(sx, sy, rad, 0, Math.PI * 2);
          }
        }
        ctx.fill();
        ctx.restore();
      };
      if (eink) {
        if (minorPx >= 28) drawDots(minor, 1, 1);
        drawDots(major, 1.5, 1);
      } else {
        drawDots(minor, 1.05, clamp((minorPx - 18) / 34, 0, 1) * 0.65);
        drawDots(major, 1.45, 0.95);
      }
    } else if (paper === 'lines') {
      const off = 10;
      let minor = 44;
      while (minor * zoom < 22) minor *= 2;
      while (minor * zoom >= 88 && minor > 22) minor /= 2;
      const major = minor * 2;
      const minorPx = minor * zoom;
      const drawRules = (step, alpha, dash) => {
        if (alpha <= 0.02) return;
        ctx.save();
        ctx.strokeStyle = rule;
        ctx.lineWidth = 1;
        ctx.globalAlpha = eink ? 1 : alpha;
        if (dash) ctx.setLineDash(dash);
        ctx.beginPath();
        const start = Math.floor((y0 - off) / step) * step + off;
        for (let wy = start; wy <= y1; wy += step) {
          const sy = Math.round((wy - cy) * zoom) + 0.5;
          ctx.moveTo(0, sy); ctx.lineTo(w, sy);
        }
        ctx.stroke();
        ctx.restore();
      };
      if (eink) {
        if (minorPx >= 28) drawRules(minor, 1, [2, 6]);
        else drawRules(major, 1, [2, 5]);
      } else {
        drawRules(minor, clamp((minorPx - 22) / 32, 0, 1) * 0.55, null);
        drawRules(major, 0.9, null);
      }
    }
    // Subtle origin crosshair at world (0,0) so it is easy to stay oriented.
    const ox = (0 - cx) * zoom, oy = (0 - cy) * zoom;
    if (ox >= -12 && ox <= w + 12 && oy >= -12 && oy <= h + 12) {
      ctx.strokeStyle = rule;
      ctx.lineWidth = 1;
      ctx.globalAlpha = eink ? 1 : 0.7;
      ctx.beginPath();
      ctx.moveTo(Math.round(ox) - 7, Math.round(oy) + 0.5); ctx.lineTo(Math.round(ox) + 8, Math.round(oy) + 0.5);
      ctx.moveTo(Math.round(ox) + 0.5, Math.round(oy) - 7); ctx.lineTo(Math.round(ox) + 0.5, Math.round(oy) + 8);
      ctx.stroke();
    }
    ctx.restore();
  }
  function drawPeers(v, ctx) {
    if (v.follow || !v.peers.size) return;
    const { x: cx, y: cy, zoom } = v.cam;
    ctx.save();
    ctx.strokeStyle = inkColor(v);
    ctx.globalAlpha = einkNow() ? 1 : 0.45;
    ctx.lineWidth = einkNow() ? 2 : 1.5;
    ctx.setLineDash([6, 5]);
    for (const p of v.peers.values()) {
      const sx = (p.cx - p.w / 2 - cx) * zoom, sy = (p.cy - p.h / 2 - cy) * zoom;
      const sw = p.w * zoom, sh = p.h * zoom;
      if (sw < 4 || sh < 4) continue;
      ctx.strokeRect(sx, sy, sw, sh);
    }
    ctx.restore();
  }
  function beginGpuZoom(v) {
    if (!isCanvas(v) || !v.camLayer || v.gpuZoom) return;
    if (v.compRaf) { cancelAnimationFrame(v.compRaf); composite(v); }
    v.gpuZoom = { x: v.cam.x, y: v.cam.y, zoom: v.cam.zoom };
  }
  function applyGpuZoom(v) {
    const g = v.gpuZoom;
    if (!g || !v.camLayer) return false;
    const s = v.cam.zoom / g.zoom;
    const tx = (g.x - v.cam.x) * v.cam.zoom;
    const ty = (g.y - v.cam.y) * v.cam.zoom;
    v.camLayer.style.transform = `translate3d(${tx.toFixed(2)}px,${ty.toFixed(2)}px,0) scale(${s.toFixed(5)})`;
    return true;
  }
  function clearGpuZoom(v) {
    v.gpuZoom = null;
    if (v.camLayer && v.camLayer.style.transform) v.camLayer.style.transform = '';
  }
  function composite(v) {
    v.compRaf = 0;
    if (v.disposed || !isCanvas(v) || !v.board || !v.boardCtx) return;
    const w = v.boardW || v.scroll.clientWidth, h = v.boardH || v.scroll.clientHeight;
    if (!w || !h) return;
    clearGpuZoom(v);
    const dpr = dprOf(), ctx = v.boardCtx, { x: cx, y: cy, zoom } = v.cam;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawPaper(v, ctx, w, h);
    let sameZoom = Math.abs(zoom - v.tileZoom) < 1e-4;
    if (!sameZoom && !v.tiles.size && (v.note.pages[0]?.strokes.length || 0) > 0) {
      tileReset(v, zoom);
      sameZoom = true;
    }
    if (sameZoom) {
      const tw = TILE_CSS / v.tileZoom;
      const tx0 = Math.floor(cx / tw), tx1 = Math.floor((cx + w / zoom) / tw);
      const ty0 = Math.floor(cy / tw), ty1 = Math.floor((cy + h / zoom) / tw);
      for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
        const tile = tileEnsure(v, tx, ty);
        if (!tile) continue;
        ctx.drawImage(tile.canvas, (tile.wx - cx) * zoom, (tile.wy - cy) * zoom, TILE_CSS, TILE_CSS);
      }
    } else {
      for (const tile of v.tiles.values()) {
        const sx = (tile.wx - cx) * zoom, sy = (tile.wy - cy) * zoom, sz = tile.worldSize * zoom;
        if (sx + sz < 0 || sy + sz < 0 || sx > w || sy > h) continue;
        ctx.drawImage(tile.canvas, sx, sy, sz, sz);
      }
    }
    drawPeers(v, ctx);
    if (v.canvasSvg) v.canvasSvg.setAttribute('viewBox', `${cx} ${cy} ${w / zoom} ${h / zoom}`);
  }
  function scheduleComposite(v) {
    if (!isCanvas(v) || v.disposed || v.compRaf) return;
    v.compRaf = requestAnimationFrame(() => composite(v));
  }
  const CURSOR_TRAIL_MS = 480;     // air-circling hover trail fade duration (non-e-ink)
  const CURSOR_STALE_MS = 1800;    // safety timeout if a peer stops sending without cursorOff
  const CURSOR_SEND_MS = 16;       // ~60 Hz live laser pointer broadcast
  const CURSOR_EINK_MS = 40;       // ~25 Hz local e-ink hover ring cap

  function cursorAccent(v, cur) {
    if (einkNow()) return '#000000';
    if (cur.color) return cur.color;
    const key = (document.documentElement.dataset.theme || '') + '|' + (document.documentElement.dataset.themeMode || '');
    if (!v.cursorCss || v.cursorCss.key !== key) {
      const c = getComputedStyle(v.root).getPropertyValue('--ink-cursor').trim() || '#d94e2a';
      v.cursorCss = { key, c };
    }
    return v.cursorCss.c;
  }
  // Draw one live pointer (hover ring, air-circling laser trail, or pressed contact).
  // Returns true while a fading trail still needs animation frames.
  function drawCursorGraphic(v, ctx, cur, now, zoom) {
    const eink = einkNow();
    const u = 1 / zoom; // one CSS pixel in world coordinates, on either surface
    const color = cursorAccent(v, cur);
    const halo = eink || lightPaper(v) ? 'rgba(255,255,255,0.9)' : 'rgba(0,0,0,0.75)';
    let animating = false;
    // Fading laser trail while hovering/circling in the air (off on e-ink to prevent ghosting).
    if (!eink && cur.trail.length) {
      const pts = cur.trail;
      if (pts.length >= 2) {
        ctx.save();
        ctx.lineCap = ctx.lineJoin = 'round';
        ctx.strokeStyle = color;
        for (let i = 1; i < pts.length; i++) {
          const age = now - pts[i].t;
          const k = clamp(1 - age / CURSOR_TRAIL_MS, 0, 1);
          if (k <= 0.01) continue;
          ctx.globalAlpha = k * k * 0.55;
          ctx.lineWidth = (1.5 + 3.2 * k) * u;
          ctx.beginPath();
          ctx.moveTo(pts[i - 1].x, pts[i - 1].y);
          ctx.lineTo(pts[i].x, pts[i].y);
          ctx.stroke();
        }
        ctx.restore();
        animating = true;
      }
    }
    if (cur.state === 'off') return animating;
    const sx = cur.x, sy = cur.y;
    ctx.save();
    const down = cur.state === 'down';
    if (cur.tool === 'eraser') {
      const er = clamp(cur.r || 10, 8 * u, 36 * u);
      if (down && !eink) {
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.14;
        ctx.beginPath(); ctx.arc(sx, sy, er, 0, Math.PI * 2); ctx.fill();
        ctx.globalAlpha = 1;
      }
      ctx.lineWidth = 3.5 * u;
      ctx.strokeStyle = halo;
      if (!down) ctx.setLineDash([4 * u, 3 * u]);
      ctx.beginPath(); ctx.arc(sx, sy, er, 0, Math.PI * 2); ctx.stroke();
      ctx.lineWidth = (down ? 2.2 : 1.7) * u;
      ctx.strokeStyle = color;
      ctx.beginPath(); ctx.arc(sx, sy, er, 0, Math.PI * 2); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = color;
      ctx.beginPath(); ctx.arc(sx, sy, 2 * u, 0, Math.PI * 2); ctx.fill();
    } else if (cur.tool === 'pan') {
      const rad = (down ? 10 : 12) * u;
      if (down) {
        ctx.fillStyle = color;
        ctx.globalAlpha = eink ? 0.25 : 0.22;
        ctx.beginPath(); ctx.arc(sx, sy, rad, 0, Math.PI * 2); ctx.fill();
        ctx.globalAlpha = 1;
      }
      ctx.lineWidth = 4 * u;
      ctx.strokeStyle = halo;
      ctx.beginPath(); ctx.arc(sx, sy, rad, 0, Math.PI * 2); ctx.stroke();
      ctx.lineWidth = (down ? 2.6 : 2.1) * u;
      ctx.strokeStyle = color;
      ctx.beginPath(); ctx.arc(sx, sy, rad, 0, Math.PI * 2); ctx.stroke();
      // Four tiny directional ticks in hover state so Pan tool reads immediately at a glance.
      if (!down) {
        const a = rad + 2.5 * u, b = rad + 6 * u;
        ctx.lineCap = 'round';
        ctx.lineWidth = 3.2 * u; ctx.strokeStyle = halo;
        ctx.beginPath();
        ctx.moveTo(sx, sy - a); ctx.lineTo(sx, sy - b);
        ctx.moveTo(sx, sy + a); ctx.lineTo(sx, sy + b);
        ctx.moveTo(sx - a, sy); ctx.lineTo(sx - b, sy);
        ctx.moveTo(sx + a, sy); ctx.lineTo(sx + b, sy);
        ctx.stroke();
        ctx.lineWidth = 1.6 * u; ctx.strokeStyle = color;
        ctx.stroke();
      }
      ctx.fillStyle = color;
      ctx.beginPath(); ctx.arc(sx, sy, (down ? 4 : 2.5) * u, 0, Math.PI * 2); ctx.fill();
    } else if (cur.tool === 'text') {
      const hh = 8 * u;
      ctx.lineCap = 'round';
      ctx.lineWidth = 4 * u; ctx.strokeStyle = halo;
      ctx.beginPath(); ctx.moveTo(sx, sy - hh); ctx.lineTo(sx, sy + hh); ctx.stroke();
      ctx.lineWidth = 2 * u; ctx.strokeStyle = color;
      ctx.beginPath(); ctx.moveTo(sx, sy - hh); ctx.lineTo(sx, sy + hh); ctx.stroke();
    } else if (cur.tool === 'lasso') {
      const rad = (down ? 7 : 10) * u;
      ctx.lineWidth = 3.5 * u; ctx.strokeStyle = halo;
      ctx.setLineDash([2.5 * u, 3 * u]);
      ctx.beginPath(); ctx.arc(sx, sy, rad, 0, Math.PI * 2); ctx.stroke();
      ctx.lineWidth = 2 * u; ctx.strokeStyle = color;
      ctx.beginPath(); ctx.arc(sx, sy, rad, 0, Math.PI * 2); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = color;
      ctx.beginPath(); ctx.arc(sx, sy, 2.2 * u, 0, Math.PI * 2); ctx.fill();
    } else {
      // Pen: clear laser ring + dot while hovering in the air; compact nib dot when touching down.
      const rad = (down ? 4.5 : 11) * u;
      if (down && !eink) {
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.22;
        ctx.beginPath(); ctx.arc(sx, sy, rad + 2 * u, 0, Math.PI * 2); ctx.fill();
        ctx.globalAlpha = 1;
      }
      ctx.lineWidth = (down ? 3 : 3.8) * u;
      ctx.strokeStyle = halo;
      ctx.beginPath(); ctx.arc(sx, sy, rad, 0, Math.PI * 2); ctx.stroke();
      ctx.lineWidth = (down ? 1.8 : 2.1) * u;
      ctx.strokeStyle = color;
      ctx.beginPath(); ctx.arc(sx, sy, rad, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = color;
      ctx.beginPath(); ctx.arc(sx, sy, (down ? 2.4 : 2.6) * u, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
    return animating;
  }
  // One presentation per receiving display frame, even if the writer is
  // sending at 125 Hz. Look up the still-live pens at paint time: a lift,
  // cancellation or disconnect can supersede the preview before we run.
  function scheduleRemoteFrame(v) {
    if (v.disposed || v.remoteRaf) return;
    v.remoteRaf = requestAnimationFrame(() => {
      v.remoteRaf = 0;
      if (v.disposed) return;
      paintWetFrame(v);
      renderCursors(v);
    });
  }
  // The live tip and its fading trail move independently of the line. A
  // small transparent window follows them: a stationary page and all the
  // ink already drawn need no repaint during the animation.
  function renderCursors(v) {
    if (v.disposed) return;
    const now = performance.now(), byPage = new Map();
    const { x, y, zoom } = isCanvas(v) ? v.cam : { x: 0, y: 0, zoom: v.scale };
    const width = isCanvas(v) ? v.boardW : v.pageW;
    const height = isCanvas(v) ? v.boardH : Math.round(v.pageW * F.PAGE_H / F.PAGE_W);
    for (const [src, cur] of v.remoteCursors) {
      while (cur.trail.length && cur.trail[0].t < now - CURSOR_TRAIL_MS) cur.trail.shift();
      if (cur.state === 'off') {
        if (cur.trail.length < 2 || !v.pages[cur.page]?.backed || einkNow()) { v.remoteCursors.delete(src); continue; }
        // Expire the trail even when the viewer pans away during the fade.
        scheduleRemoteFrame(v);
      }
      if (!v.pages[cur.page]?.backed) continue;
      if (!byPage.has(cur.page)) byPage.set(cur.page, []);
      byPage.get(cur.page).push(cur);
    }
    for (const [pi, layer] of v.pageCursorLayers) {
      if (!byPage.has(pi)) { layer.canvas.remove(); v.pageCursorLayers.delete(pi); }
    }
    for (const [pi, list] of byPage) {
      const pg = v.pages[pi];
      let left = width, top = height, right = 0, bottom = 0;
      const include = (p, pad) => {
        const sx = (p.x - x) * zoom, sy = (p.y - y) * zoom;
        left = Math.min(left, sx - pad); top = Math.min(top, sy - pad);
        right = Math.max(right, sx + pad); bottom = Math.max(bottom, sy + pad);
      };
      for (const cur of list) {
        include(cur, 40); // the largest eraser plus its outline
        for (const p of cur.trail) include(p, 4);
      }
      let layer = v.pageCursorLayers.get(pi);
      if (right <= 0 || bottom <= 0 || left >= width || top >= height) {
        if (layer) { layer.canvas.remove(); v.pageCursorLayers.delete(pi); }
        continue;
      }
      if (!layer) {
        const canvas = document.createElement('canvas');
        canvas.className = 'ink-cursor-layer';
        canvas.setAttribute('aria-hidden', 'true');
        pg.el.appendChild(canvas);
        layer = { canvas, ctx: canvas.getContext('2d'), w: 0, h: 0 };
        v.pageCursorLayers.set(pi, layer);
      }
      // Grow in chunks, not by a pixel on every move. Never allocate a
      // world-sized bitmap for a peer pointing outside our viewport.
      const tracing = list.some(cur => cur.trail.length > 1);
      const w = Math.min(width, Math.max(tracing ? layer.w : 0, Math.ceil((right - left) / 128) * 128));
      const h = Math.min(height, Math.max(tracing ? layer.h : 0, Math.ceil((bottom - top) / 128) * 128));
      const { canvas, ctx } = layer, dpr = dprOf();
      if (w !== layer.w || h !== layer.h || dpr !== layer.dpr) {
        canvas.width = Math.ceil(w * dpr); canvas.height = Math.ceil(h * dpr);
        canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
        Object.assign(layer, { w, h, dpr });
      } else {
        ctx.resetTransform();
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
      const l = clamp(Math.floor(left), 0, width - w), t = clamp(Math.floor(top), 0, height - h);
      canvas.style.transform = `translate3d(${l}px,${t}px,0)`;
      ctx.setTransform(zoom * dpr, 0, 0, zoom * dpr, -(x * zoom + l) * dpr, -(y * zoom + t) * dpr);
      for (const cur of list) if (drawCursorGraphic(v, ctx, cur, now, zoom)) scheduleRemoteFrame(v);
    }
  }
  // GPU-composited local hover ring (transform-only; never repaints canvases).
  function paintLocalCursor(v) {
    const el = v && v.localCursorEl;
    if (!el || v.disposed) return;
    const cur = v.localHover ? v.localCursor : null;
    if (!cur || cur.state !== 'hover') {
      if (!el.hidden) el.hidden = true;
      return;
    }
    let sx, sy;
    if (isCanvas(v)) {
      sx = (cur.x - v.cam.x) * v.cam.zoom;
      sy = (cur.y - v.cam.y) * v.cam.zoom;
    } else {
      const pg = v.pages[cur.page];
      if (!pg || !pg.el) { if (!el.hidden) el.hidden = true; return; }
      const pr = pg.el.getBoundingClientRect(), sr = v.stageCache ? v.stageCache.sr : v.scroll.getBoundingClientRect();
      sx = pr.left - sr.left + (cur.x / F.PAGE_W) * pr.width;
      sy = pr.top - sr.top + (cur.y / F.PAGE_H) * pr.height;
    }
    const bw = v.boardW || v.stageCache?.sr?.width || v.scroll.clientWidth || 0;
    const bh = v.boardH || v.stageCache?.sr?.height || v.scroll.clientHeight || 0;
    if (!Number.isFinite(sx) || !Number.isFinite(sy) || sx < -24 || sy < -24 || (bw > 0 && sx > bw + 24) || (bh > 0 && sy > bh + 24)) {
      if (!el.hidden) el.hidden = true;
      return;
    }
    const eink = einkNow();
    const tool = cur.tool || 'pen';
    const size = tool === 'eraser' ? Math.round(clamp((cur.r || 10) * (isCanvas(v) ? v.cam.zoom : v.scale) * 2, 16, 72))
      : tool === 'pan' ? 24
      : tool === 'lasso' ? 20
      : eink ? 10 : 14;
    const color = eink ? '' : (cur.color || '');
    const look = tool + '|' + size + '|' + color;
    if (v.localCursorLook !== look) {
      v.localCursorLook = look;
      el.dataset.tool = tool;
      el.style.setProperty('--lc-size', size + 'px');
      if (color) el.style.setProperty('--lc-color', color);
      else el.style.removeProperty('--lc-color');
    }
    el.style.transform = `translate3d(${sx.toFixed(1)}px,${sy.toFixed(1)}px,0)`;
    if (el.hidden) el.hidden = false;
  }
  function invalidateStageCache(v) { if (v) v.stageCache = null; }
  function getStageCache(v) {
    const now = performance.now();
    if (v.stageCache && now - v.stageCache.at < 350) return v.stageCache;
    const off = frameOffset() || [0, 0];
    const sr = v.scroll.getBoundingClientRect();
    const overlays = [];
    for (const sel of ['.ink-pop:not([hidden])', '.ink-hud:not([hidden])', '.ink-drawing-bar:not([hidden])', '.ink-tidy-bar:not([hidden])', '.ink-sem-panel:not([hidden])', '.ink-sel-bar:not([hidden])']) {
      const el = v.root.querySelector(sel);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) overlays.push(r);
    }
    return (v.stageCache = { at: now, ox: off[0], oy: off[1], sr, overlays });
  }
  function pointInCachedOverlay(sc, cx, cy) {
    for (const r of sc.overlays) {
      if (cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom) return true;
    }
    return false;
  }
  function onPeerCursor(v, m) {
    if (v.disposed || !v.note) return;
    const now = performance.now();
    let cur = v.remoteCursors.get(m.source);
    const prevState = cur?.state;
    const prevPage = cur?.page;
    if (!cur) {
      cur = { page: m.page || 0, x: m.x, y: m.y, state: m.state, tool: m.tool, color: m.color || '', r: m.r || 0, trail: [], updatedAt: now, timer: 0, fromWet: false };
      v.remoteCursors.set(m.source, cur);
    } else {
      cur.page = m.page || 0; cur.x = m.x; cur.y = m.y; cur.state = m.state; cur.tool = m.tool;
      cur.color = m.color || ''; cur.r = m.r || 0; cur.updatedAt = now; cur.fromWet = false;
    }
    if (m.state === 'hover' && !einkNow()) {
      if (prevState !== 'hover' || prevPage !== cur.page) cur.trail = [];
      const last = cur.trail[cur.trail.length - 1];
      if (!last || Math.hypot(m.x - last.x, m.y - last.y) >= 1.5 / Math.max(0.1, v.scale)) {
        cur.trail.push({ x: m.x, y: m.y, t: now });
        if (cur.trail.length > 64) cur.trail.shift(); // 480 ms at up to 125 Hz
      }
    } else {
      cur.trail = [];
    }
    clearTimeout(cur.timer);
    cur.timer = setTimeout(() => onPeerCursorOff(v, m.source), CURSOR_STALE_MS);
    scheduleRemoteFrame(v);
  }
  function onPeerCursorOff(v, source) {
    if (source == null) {
      for (const cur of v.remoteCursors.values()) clearTimeout(cur.timer);
      v.remoteCursors.clear();
      renderCursors(v);
      return;
    }
    const cur = v.remoteCursors.get(source);
    if (!cur) return;
    clearTimeout(cur.timer); cur.timer = 0;
    if (!einkNow() && cur.trail && cur.trail.length >= 2) {
      cur.state = 'off';
    } else {
      v.remoteCursors.delete(source);
    }
    renderCursors(v);
  }
  function emitCursor(v, page, wx, wy, state, tool, { color = '', r = 0, local = false, force = false } = {}) {
    if (!v || v.disposed || !v.note) return;
    clearTimeout(v.cursorOffTimer); v.cursorOffTimer = 0;
    const now = performance.now();
    const eink = einkNow();
    // Local pen hover ring (GPU-composited DOM element; never repaints canvases
    // and never shown while touching down so /dev/ebc stays untouched).
    if (local && v.localHover && state === 'hover') {
      const prev = v.localCursor;
      const moved = !prev || prev.page !== page || Math.hypot((wx - prev.x) * v.scale, (wy - prev.y) * v.scale) >= 2;
      if (!eink || !prev || (now - prev.updatedAt >= CURSOR_EINK_MS && moved)) {
        v.localCursor = { page, x: wx, y: wy, state: 'hover', tool, color, r, trail: [], updatedAt: now };
        paintLocalCursor(v);
      }
    } else if (v.localCursor && (state === 'down' || !local || !v.localHover)) {
      v.localCursor = null;
      paintLocalCursor(v);
    }
    // Live remote laser/pointer broadcast to all watching screens.
    if (!v.live?.cursorReady) return;
    if (!Number.isFinite(wx) || !Number.isFinite(wy) || Math.abs(wx) > 9e6 || Math.abs(wy) > 9e6) return;
    const key = state + '|' + tool + '|' + page;
    if (!force && v.cursorSentKey === key && now - v.cursorSentAt < CURSOR_SEND_MS) return;
    v.cursorSentAt = now;
    v.cursorSentKey = key;
    v.live.sendCursor({ page, x: +wx.toFixed(1), y: +wy.toFixed(1), state, tool, color, r: +r.toFixed(1) });
  }
  function clearLocalCursor(v, { delay = 0 } = {}) {
    if (!v || v.disposed) return;
    clearTimeout(v.cursorOffTimer); v.cursorOffTimer = 0;
    const run = () => {
      v.cursorOffTimer = 0;
      if (v.disposed) return;
      if (v.localCursor) { v.localCursor = null; paintLocalCursor(v); }
      if (delay > 0 && (v.preview || v.draw)) return;
      if (v.cursorSentKey) { v.cursorSentKey = ''; v.live?.sendCursor(null); }
    };
    if (delay > 0) v.cursorOffTimer = setTimeout(run, delay);
    else run();
  }
  // Android native stylus hover & eraser/lasso contact (MainActivity / InkOverlay).
  window.fileInkCursor = (x10, y10, state, erasing) => {
    const v = view;
    if (!v || v.disposed || !v.note) return;
    v.nativeCursorAt = performance.now();
    if (state === 'off') { clearLocalCursor(v, { delay: 60 }); return; }
    const sc = getStageCache(v);
    const cx = x10 / 10 - sc.ox, cy = y10 / 10 - sc.oy;
    const sr = sc.sr;
    if (cx < sr.left || cx > sr.right || cy < sr.top || cy > sr.bottom || (state === 'hover' && pointInCachedOverlay(sc, cx, cy))) {
      clearLocalCursor(v, { delay: 60 });
      return;
    }
    const page = isCanvas(v) ? 0 : pageAt(v, cy);
    const rect = isCanvas(v) ? sr : surfaceRect(v, page);
    if (!rect || !rect.width || !rect.height) return;
    const [wx, wy] = toWorld(v, rect, cx, cy);
    const tool = erasing ? 'eraser' : v.tool;
    const r = tool === 'eraser' ? eraseRadius(v) : v.width;
    // Android already keeps only the latest sample and paces the bridge.
    // Throttling it again here loses the last position when the pen pauses.
    emitCursor(v, page, wx, wy, state === 'down' ? 'down' : 'hover', tool, { color: v.color, r, local: true, force: true });
  };
  // Request software rasterization only for incoming live ink. Chromium
  // can otherwise block its main thread waiting for a large GPU canvas to
  // finish after each tiny update (design/98). This is a browser hint, not
  // a GPU switch. Local ink, the pointer and the finished board stay separate.
  function wetContext(canvas) {
    return canvas.getContext('2d', { willReadFrequently: true });
  }
  // A packet starts at the previous endpoint. Draw only the new segment,
  // even when the preceding packet was skipped. Never join across a gap.
  function paintWetPoints(ctx, m, zoom) {
    const pen = F.penOf(m), pts = m.pts;
    const alpha = ctx.globalAlpha;
    for (let k = pts.length === 3 ? 0 : 3; k < pts.length; k += 3) {
      const x = pts[k], y = pts[k + 1], px = k ? pts[k - 3] : x, py = k ? pts[k - 2] : y;
      const width = Math.max(1 / zoom, m.w * F.nib(pen,pts[k+2],Math.atan2(y-py,x-px),m.brush,m.tilt,m.azimuth));
      if (media) ctx.globalAlpha = alpha * media.wet(pen,pts[k+2],m.brush,m.tilt,m.speed,m.distance);
      ctx.beginPath();
      if (!k) { ctx.arc(x, y, width / 2, 0, Math.PI * 2); ctx.fill(); }
      else { ctx.lineWidth = width; ctx.moveTo(px, py); ctx.lineTo(x, y); ctx.stroke(); }
    }
    ctx.globalAlpha = alpha;
  }
  function paintWetBatch(v, m) {
    const ctx = v.remoteCtx, { x, y, zoom } = v.cam, scale = zoom * dprOf();
    const pen = F.penOf(m);
    ctx.setTransform(scale, 0, 0, scale, -x * scale, -y * scale);
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.globalAlpha = F.appearance(m).opacity * (pen.fill === 'highlight' && !lightPaper(v) ? .4 : pen.fill === 'grain' ? .8 : 1);
    ctx.globalCompositeOperation = pen.fill === 'highlight' && lightPaper(v) ? 'multiply' : 'source-over';
    ctx.fillStyle = ctx.strokeStyle = liveColor(v, m);
    paintWetPoints(ctx, m, zoom);
  }
  function paintWetFrame(v) {
    for (const st of v.wetCanvas.values()) {
      if (st.painted === st.batches.length) continue;
      if (!st.painted) v.remoteBoard.dataset.wet = '1';
      for (; st.painted < st.batches.length; st.painted++) paintWetBatch(v, st.batches[st.painted]);
    }
    // Page layers scroll with their paper. Once painted, a packet can be
    // released immediately; only the infinite board needs a replay cache.
    for (const layer of v.wet.values()) {
      const { canvas, ctx, batches } = layer;
      if (!batches.length) continue;
      const first = batches[0];
      if (first.start || canvas.hidden) {
        const pen = F.penOf(first);
        ctx.clearRect(0, 0, F.PAGE_W, F.PAGE_H); canvas.hidden = false;
        canvas.style.opacity = String(F.appearance(first).opacity * (pen.fill === 'highlight' && !lightPaper(v) ? .4 : pen.fill === 'grain' ? .8 : 1));
        canvas.style.mixBlendMode = pen.fill === 'highlight' && lightPaper(v) ? 'multiply' : '';
        ctx.fillStyle = ctx.strokeStyle = liveColor(v, first);
      }
      for (const batch of batches) paintWetPoints(ctx, batch, v.scale);
      batches.length = layer.samples = 0;
    }
  }
  // Camera changes and pen removal reproject only the part already on
  // screen. Pending segments will paint once, with the new transform.
  function renderRemoteBoard(v) {
    if (!v.remoteBoard || v.disposed || !v.remoteBoard.hasAttribute('data-wet')) return;
    const ctx = v.remoteCtx;
    ctx.resetTransform();
    ctx.clearRect(0, 0, v.remoteBoard.width, v.remoteBoard.height);
    let visible = false;
    for (const st of v.wetCanvas.values()) {
      if (st.painted) visible = true;
      for (let i = 0; i < st.painted; i++) paintWetBatch(v, st.batches[i]);
    }
    if (!visible) v.remoteBoard.removeAttribute('data-wet');
  }
  function settleTiles(v) {
    clearTimeout(v.tileTimer); v.tileTimer = 0;
    if (v.disposed || !isCanvas(v)) return;
    v.zooming = false;
    v.scale = v.cam.zoom;
    setMinR(v);
    if (Math.abs(v.tileZoom - v.cam.zoom) >= 1e-4) tileReset(v, v.cam.zoom);
    // Clear CSS GPU transform and repaint crisply in the same frame (zero flicker).
    if (v.compRaf) { cancelAnimationFrame(v.compRaf); v.compRaf = 0; }
    composite(v);
    if (v.nativeOn) { try { nativeInk()?.setWidth?.(v.tool === 'lasso' ? 1.6 : v.width * v.scale); } catch {} }
  }
  function scheduleTileSettle(v, ms = 110) {
    if (v.pinch) return; // never stall mid-pinch: settle immediately when fingers lift
    clearTimeout(v.tileTimer);
    v.tileTimer = setTimeout(() => settleTiles(v), ms);
  }
  function stopCamAnim(v) {
    if (v.camAnim) { cancelAnimationFrame(v.camAnim); v.camAnim = 0; }
    v.camTarget = null;
  }
  function stopCanvasMotion(v) {
    stopCamAnim(v);
    if (v.inertiaRaf) { cancelAnimationFrame(v.inertiaRaf); v.inertiaRaf = 0; }
  }
  function userMoved(v) {
    stopCanvasMotion(v);
    v.fitMode = null;
    v.userActiveAt = performance.now();
    if (v.follow) { v.follow = false; paintHud(v); }
  }
  function viewportHasWriting(v) {
    if (!isCanvas(v) || !v.note) return true;
    const page = v.note.pages[0];
    if (!page || (!page.strokes.length && !page.texts.length)) return true;
    const w = v.boardW || v.scroll.clientWidth || 800, h = v.boardH || v.scroll.clientHeight || 600;
    const x0 = v.cam.x, y0 = v.cam.y, x1 = x0 + w / v.cam.zoom, y1 = y0 + h / v.cam.zoom;
    if (gridQuery(v, x0, y0, x1, y1).length) return true;
    for (const t of page.texts) {
      const q = tbox(t);
      if (q.x1 >= x0 && q.x0 <= x1 && q.y1 >= y0 && q.y0 <= y1) return true;
    }
    return false;
  }
  function cameraChanged(v, { user = false, zooming = false, settle = false } = {}) {
    if (!isCanvas(v) || v.disposed) return;
    v.scale = v.cam.zoom;
    setMinR(v);
    if (settle) {
      v.zooming = false;
      clearTimeout(v.tileTimer); v.tileTimer = 0;
      if (Math.abs(v.tileZoom - v.cam.zoom) >= 1e-4) tileReset(v, v.cam.zoom);
      if (v.compRaf) { cancelAnimationFrame(v.compRaf); v.compRaf = 0; }
      composite(v);
      if (v.nativeOn) { try { nativeInk()?.setWidth?.(v.tool === 'lasso' ? 1.6 : v.width * v.scale); } catch {} }
    } else if (zooming && v.gpuZoom) {
      v.zooming = true;
      applyGpuZoom(v);
      if (!v.pinch) scheduleTileSettle(v);
    } else {
      if (zooming) { v.zooming = true; if (!v.pinch) scheduleTileSettle(v); }
      scheduleComposite(v);
    }
    if (v.wetCanvas.size) renderRemoteBoard(v);
    if (v.remoteCursors.size) renderCursors(v);
    if (v.localCursor) paintLocalCursor(v);
    if (v.sel) showSel(v);
    if (v.edit) placeEdit(v);
    if (v.pasteBar && v.pasteWorld) placePasteBar(v);
    paintHud(v);
    rememberPlace(v);
    if (user) { v.userActiveAt = performance.now(); broadcastView(v, settle); }
  }
  function setCamera(v, x, y, zoom, opts = {}) {
    if (opts.user && !opts.inertia) userMoved(v);
    v.cam.x = x; v.cam.y = y; v.cam.zoom = clamp(zoom, ZOOM_MIN, ZOOM_MAX);
    cameraChanged(v, opts);
  }
  function zoomAt(v, clientX, clientY, nextZoom, { user = true, zooming = true, settle = false } = {}) {
    if (zooming && !settle) beginGpuZoom(v);
    const sr = v.scroll.getBoundingClientRect();
    const sx = clientX - sr.left, sy = clientY - sr.top;
    const z0 = v.cam.zoom, z1 = clamp(nextZoom, ZOOM_MIN, ZOOM_MAX);
    const wx = v.cam.x + sx / z0, wy = v.cam.y + sy / z0;
    setCamera(v, wx - sx / z1, wy - sy / z1, z1, { user, zooming, settle });
  }
  function zoomStep(v, factor) {
    if (!isCanvas(v)) return;
    userMoved(v);
    const sr = v.scroll.getBoundingClientRect();
    zoomAt(v, sr.left + sr.width / 2, sr.top + sr.height / 2, v.cam.zoom * factor, { user: true, zooming: false, settle: true });
  }
  function zoomReset(v) {
    if (!isCanvas(v)) return;
    userMoved(v);
    if (!F.isBlankNote(v.note) && !viewportHasWriting(v)) {
      fitRecent(v, { user: true, zoom: 1 });
      return;
    }
    const sr = v.scroll.getBoundingClientRect();
    zoomAt(v, sr.left + sr.width / 2, sr.top + sr.height / 2, 1, { user: true, zooming: false, settle: true });
  }
  function recentBounds(v) {
    const page = v.note && v.note.pages[0];
    if (!page) return null;
    const items = [];
    for (const s of page.strokes) items.push({ t: s.t0 || 0, b: boxOf(s) });
    for (const t of page.texts) items.push({ t: t.t0 || 0, b: tbox(t) });
    if (!items.length) return null;
    items.sort((a, b) => a.t - b.t);
    const anchor = items[items.length - 1].b;
    const acx = (anchor.x0 + anchor.x1) / 2, acy = (anchor.y0 + anchor.y1) / 2;
    let x0 = anchor.x0, y0 = anchor.y0, x1 = anchor.x1, y1 = anchor.y1;
    // Include recent neighbors within a readable cluster around the latest mark.
    for (let i = items.length - 2, n = 0; i >= 0 && n < 24; i--) {
      const b = items[i].b;
      if (Math.hypot((b.x0 + b.x1) / 2 - acx, (b.y0 + b.y1) / 2 - acy) > 900) continue;
      x0 = Math.min(x0, b.x0); y0 = Math.min(y0, b.y0); x1 = Math.max(x1, b.x1); y1 = Math.max(y1, b.y1);
      n++;
    }
    return { x0, y0, x1, y1 };
  }
  function fitRecent(v, { user = true, zoom = null } = {}) {
    if (!isCanvas(v) || v.disposed) return;
    if (user) userMoved(v);
    const sr = v.scroll.getBoundingClientRect(), w = sr.width || 800, h = sr.height || 600;
    const b = recentBounds(v);
    if (!b) { setCamera(v, 0, 0, 1, { user, settle: true }); return; }
    const pad = 60, bw = Math.max(120, b.x1 - b.x0 + pad * 2), bh = Math.max(120, b.y1 - b.y0 + pad * 2);
    const z = zoom != null ? clamp(zoom, ZOOM_MIN, ZOOM_MAX) : clamp(Math.min(w / bw, h / bh, 1.15), 0.75, 1.15);
    const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
    setCamera(v, cx - w / (2 * z), cy - h / (2 * z), z, { user, settle: true });
    v.fitMode = 'recent';
    paintHud(v);
  }
  function fitCanvas(v, { maxZoom = 1.5, user = true, bounds = null } = {}) {
    if (!isCanvas(v) || v.disposed) return;
    if (user) userMoved(v);
    const sr = v.scroll.getBoundingClientRect(), w = sr.width || 800, h = sr.height || 600;
    const b = bounds || F.contentBounds(v.note.pages[0]);
    if (!b) { setCamera(v, 0, 0, 1, { user, settle: true }); return; }
    const pad = 60, bw = Math.max(80, b.x1 - b.x0 + pad * 2), bh = Math.max(80, b.y1 - b.y0 + pad * 2);
    const z = clamp(Math.min(w / bw, h / bh, maxZoom), ZOOM_MIN, ZOOM_MAX);
    const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
    setCamera(v, cx - w / (2 * z), cy - h / (2 * z), z, { user, settle: true });
    v.fitMode = 'all';
    paintHud(v);
  }
  // On a huge board, clicking Fit once shows the whole canvas; clicking it
  // again (shown as "Latest") jumps right back into the recent writing cluster.
  function fitOrRecent(v) {
    if (!isCanvas(v) || v.disposed) return;
    if (v.fitMode === 'all' && v.cam.zoom < 0.7) fitRecent(v, { user: true });
    else fitCanvas(v, { user: true });
  }
  function broadcastView(v, force = false, active = true) {
    if (!isCanvas(v) || !v.live || v.disposed) return;
    const now = performance.now();
    if (!force && v.viewSentAt && now - v.viewSentAt < 40) return;
    const w = v.boardW, h = v.boardH;
    if (!w || !h) return;
    const z = v.cam.zoom;
    v.viewSentAt = now;
    v.live.sendView({ cx: +(v.cam.x + w / (2 * z)).toFixed(1), cy: +(v.cam.y + h / (2 * z)).toFixed(1),
      zoom: +z.toFixed(4), w: +(w / z).toFixed(1), h: +(h / z).toFixed(1), active });
  }
  function animateCameraTo(v, tx, ty, tz) {
    stopCamAnim(v);
    if (einkNow()) { setCamera(v, tx, ty, tz, { user: false, settle: true }); return; }
    if (Math.abs(tz - v.cam.zoom) > 0.005) beginGpuZoom(v);
    v.camTarget = { x: tx, y: ty, z: tz };
    const step = () => {
      v.camAnim = 0;
      if (v.disposed || !v.camTarget || !v.follow) return;
      const T = v.camTarget, dx = T.x - v.cam.x, dy = T.y - v.cam.y, dz = T.z - v.cam.zoom;
      if (Math.abs(dx) * v.cam.zoom < 0.8 && Math.abs(dy) * v.cam.zoom < 0.8 && Math.abs(dz) < 0.002) {
        v.camTarget = null;
        setCamera(v, T.x, T.y, T.z, { user: false, settle: true });
        return;
      }
      const k = 0.28;
      setCamera(v, v.cam.x + dx * k, v.cam.y + dy * k, v.cam.zoom + dz * k, { user: false, zooming: !!v.gpuZoom || Math.abs(dz) > 0.003 });
      v.camAnim = requestAnimationFrame(step);
    };
    v.camAnim = requestAnimationFrame(step);
  }
  function applyFollowPeer(v, p) {
    const w = v.boardW, h = v.boardH;
    if (!w || !h) return;
    const tz = clamp(Math.min(w / p.w, h / p.h), ZOOM_MIN, ZOOM_MAX);
    const tx = p.cx - w / (2 * tz), ty = p.cy - h / (2 * tz);
    // A pen-down repeats its viewport. Don't start a new animation or
    // re-rasterize an identical board on each letter.
    const target = v.camTarget;
    if (target ? target.x === tx && target.y === ty && target.z === tz
      : v.cam.x === tx && v.cam.y === ty && v.cam.zoom === tz) return;
    animateCameraTo(v, tx, ty, tz);
  }
  function onPeerView(v, m) {
    if (!isCanvas(v) || v.disposed) return;
    v.peers.set(m.source, { ...m, at: performance.now() });
    paintHud(v);
    if (v.follow && m.active && !v.draw && !v.pan && !v.pinch && !v.drag && !v.lasso) applyFollowPeer(v, m);
    else scheduleComposite(v);
  }
  function onPeerViewOff(v, source) {
    if (source == null) v.peers.clear();
    else v.peers.delete(source);
    paintHud(v);
    scheduleComposite(v);
  }
  function toggleFollow(v) {
    if (!isCanvas(v)) return;
    v.follow = !v.follow;
    paintHud(v);
    if (v.follow && v.peers.size) {
      let best = null;
      for (const p of v.peers.values()) if (!best || p.at > best.at) best = p;
      if (best) applyFollowPeer(v, best);
    } else scheduleComposite(v);
  }
  function unionBox(list) {
    const b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    for (const s of list) {
      const o = boxOf(s), pad = Math.max(0, F.strokePad(s) - 8);
      b.x0 = Math.min(b.x0, o.x0-pad); b.y0 = Math.min(b.y0, o.y0-pad);
      b.x1 = Math.max(b.x1, o.x1+pad); b.y1 = Math.max(b.y1, o.y1+pad);
    }
    return b;
  }
  function paperEl(paper) {
    const g = document.createElementNS(SVGNS, 'g');
    g.setAttribute('class', 'ink-paper ink-paper-' + paper);
    const add = (tag, attrs) => { const n = document.createElementNS(SVGNS, tag); for (const [k, val] of Object.entries(attrs)) n.setAttribute(k, val); g.appendChild(n); return n; };
    add('rect', { class: 'ink-paper-bg', width: F.PAGE_W, height: F.PAGE_H });
    let d = '';
    if (paper === 'lines') for (let y = 98; y < F.PAGE_H - 30; y += 44) d += `M60 ${y}H${F.PAGE_W - 60}`;
    if (paper === 'grid') { for (let y = 40; y < F.PAGE_H; y += 40) d += `M0 ${y}H${F.PAGE_W}`; for (let x = 40; x < F.PAGE_W; x += 40) d += `M${x} 0V${F.PAGE_H}`; }
    if (d) add('path', { class: 'ink-rule', d });
    if (paper === 'dots') {
      let dots = '';
      for (let y = 40; y < F.PAGE_H; y += 40) for (let x = 40; x < F.PAGE_W; x += 40) dots += `M${x - 1.5} ${y}a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0`;
      add('path', { class: 'ink-dotgrid', d: dots });
    }
    return g;
  }

  // The extra layer, drawn from the parsed tree and never as markup: only
  // shapes, text and pictures with safe addresses, no scripts, no handlers,
  // no outside requests (a note an agent wrote must not run code here).
  const SAFE_TAGS = new Set(['g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan', 'image', 'title', 'desc']);
  const SAFE_ATTRS = /^(d|x|y|x1|y1|x2|y2|cx|cy|r|rx|ry|width|height|points|transform|fill|fill-opacity|fill-rule|stroke|stroke-width|stroke-opacity|stroke-linecap|stroke-linejoin|stroke-dasharray|opacity|font-size|font-family|font-weight|font-style|text-anchor|dominant-baseline|preserveAspectRatio|data-[\w-]+)$/;
  function safeSvg(node, notePath) {
    if (node.text != null) return document.createTextNode(node.text);
    if (!node.tag || !SAFE_TAGS.has(node.tag)) return null;
    const el = document.createElementNS(SVGNS, node.tag);
    for (const [k, val] of Object.entries(node.attrs)) {
      if (SAFE_ATTRS.test(k) && !/url\s*\(|javascript:|expression\s*\(/i.test(val)) el.setAttribute(k, val);
    }
    if (node.tag === 'image') {
      const href = node.attrs.href || node.attrs['xlink:href'] || '';
      if (/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(href)) el.setAttribute('href', href);
      else if (href && !/^[a-z][\w+.-]*:|^\/\//i.test(href)) el.setAttribute('href', '/api/doc/asset?' + new URLSearchParams({ doc: notePath, src: href }));
    }
    for (const c of node.children || []) { const n = safeSvg(c, notePath); if (n) el.appendChild(n); }
    return el;
  }

  // ---- input ----
  // pointerrawupdate, where there is one (Chromium, secure pages), hands
  // each pen sample over as it arrives instead of once per frame: the web's
  // requestUnbufferedDispatch. Elsewhere pointermove with its coalesced
  // samples, so a fast stroke keeps every point either way.
  const RAW = 'onpointerrawupdate' in window && window.isSecureContext;
  function wireInput(v) {
    const sc = v.scroll;
    const on = (el, type, fn, opts) => { el.addEventListener(type, fn, opts); v.cleanups.push(() => el.removeEventListener(type, fn, opts)); };
    on(sc, 'pointerdown', ev => pointerDown(v, ev));
    on(sc, RAW ? 'pointerrawupdate' : 'pointermove', ev => pointerMove(v, ev));
    if (RAW) on(sc, 'pointermove', ev => {
      if (v.draw || v.pan || v.pinch || v.lasso || v.drag) ev.preventDefault();
      else hoverMove(v, ev);
    });
    on(sc, 'pointerup', ev => pointerUp(v, ev));
    on(sc, 'pointercancel', ev => pointerUp(v, ev, true));
    // Only our own capture ending counts. On a touch screen the browser first
    // gives the pen to the element under it; taking it for the page makes
    // that element report a lost capture, which bubbles here: read as a
    // lift, it ended every line after its first point (a note from the
    // tablet held only one-point strokes of 7 ms).
    on(sc, 'lostpointercapture', ev => {
      if (ev.target !== sc) return;
      if ([v.draw, v.lasso, v.drag].some(d => d && d.id === ev.pointerId) || (v.pan && v.pan.id === ev.pointerId) || v.touches.has(ev.pointerId)) pointerUp(v, ev);
    });
    // No long-press menu, no text selection, no drag of the page's pictures.
    on(sc, 'contextmenu', ev => { if (v.draw || v.pan || v.suppressCtx || isCanvas(v) || ev.pointerType === 'pen' || ev.pointerType === 'touch') ev.preventDefault(); });
    on(sc, 'dragstart', ev => ev.preventDefault());
    on(sc, 'wheel', ev => wheelCanvas(v, ev), { passive: false });
    on(sc, 'scroll', () => { if (isCanvas(v)) return; if (!v.draw) settleLive(v, true); if (v.localCursor) paintLocalCursor(v); rememberPlace(v); }, { passive: true });
    on(v.root, 'keydown', ev => keyDown(v, ev));
    on(v.root, 'keyup', ev => keyUp(v, ev));
    on(sc, 'pointerleave', () => clearLocalCursor(v));
    on(window, 'blur', () => { if (v.spacePan) { v.spacePan = false; delete v.root.dataset.spacePan; } clearLocalCursor(v); });
    on(document, 'visibilitychange', () => { if (document.hidden) clearLocalCursor(v); });
    on(v.root, 'paste', ev => pasteEvent(v, ev));
    const ro = new ResizeObserver(() => { if (!v.disposed && !v.draw) { layout(v); native(v, true, { regionOnly: true }); v.seedCovers?.(); holesSoon(v, 120); } });
    ro.observe(sc);
    v.cleanups.push(() => ro.disconnect());
  }

  function pageAt(v, clientY) {
    if (isCanvas(v)) return 0;
    let best = 0, bestD = Infinity;
    v.pages.forEach((p, i) => {
      const r = p.el.getBoundingClientRect();
      const d = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0;
      if (d < bestD) { bestD = d; best = i; }
    });
    return best;
  }
  function toPage(rect, x, y) { return [(x - rect.left) / rect.width * F.PAGE_W, (y - rect.top) / rect.height * F.PAGE_H]; }
  function surfaceRect(v, page) { return isCanvas(v) ? v.scroll.getBoundingClientRect() : v.pages[page].el.getBoundingClientRect(); }
  function toWorld(v, rect, x, y, cam = v.cam) {
    if (isCanvas(v)) return [cam.x + (x - rect.left) / cam.zoom, cam.y + (y - rect.top) / cam.zoom];
    return toPage(rect, x, y);
  }

  // ---- finger taps: two fingers undo, three redo ----
  // A tap of two (three) fingers: all down and up again within 400 ms,
  // none moving more than 20 px, no hand-sized contact, no pen meanwhile.
  // Where the app's layer has the note, the app sees the fingers first and
  // says so (fileInkGesture); here only when it does not.
  function tapTrack(v, ev, phase) {
    if (ev.pointerType !== 'touch' || v.nativeOn) return;
    const now = performance.now();
    let g = v.gesture;
    if (phase === 'down') {
      if (!g || !g.fingers.size) {
        g = v.gesture = { t0: now, fingers: new Map(), max: 0, bad: false, strokes: v.rev };
        // A touch while a two-finger tap waits: a double tap (the AINOTE's
        // e-ink refresh), not an undo, and not one itself either.
        if (v.pendingUndo) { clearTimeout(v.pendingUndo); v.pendingUndo = 0; g.bad = true; }
      }
      if (Math.max(ev.width || 0, ev.height || 0) > PALM_SIZE) g.bad = true;
      g.fingers.set(ev.pointerId, [ev.clientX, ev.clientY]);
      g.max = Math.max(g.max, g.fingers.size);
      return;
    }
    if (!g || !g.fingers.has(ev.pointerId)) return;
    const [x0, y0] = g.fingers.get(ev.pointerId);
    if (Math.hypot(ev.clientX - x0, ev.clientY - y0) > 26) g.bad = true;
    if (phase === 'move') return;
    g.fingers.delete(ev.pointerId);
    if (phase === 'cancel') g.bad = true;
    if (g.fingers.size) return;
    v.gesture = null;
    if (g.bad || now - g.t0 > 500 || v.draw || v.rev !== g.strokes || (g.max !== 2 && g.max !== 3)) return;
    if (v.pan) { try { v.scroll.releasePointerCapture(v.pan.id); } catch {} v.pan = null; }
    for (const id of v.touches.keys()) { try { v.scroll.releasePointerCapture(id); } catch {} }
    v.touches.clear(); v.pinch = null; clearGpuZoom(v); delete v.root.dataset.panning;
    if (g.max === 3) return gesture(v, 'redo');
    // Two fingers wait for a second tap that would make it the refresh gesture.
    v.pendingUndo = setTimeout(() => { v.pendingUndo = 0; gesture(v, 'undo'); }, DOUBLE_TAP_MS);
  }
  function gesture(v, kind) {
    if (!v || v.disposed || !v.note || v.ws.readOnly) return;
    const list = kind === 'undo' ? v.undo : v.redo;
    if (!list.length) return toastSafe(kind === 'undo' ? 'Nothing to undo.' : 'Nothing to redo.');
    kind === 'undo' ? undo(v) : redo(v);
    if (kind === 'undo' && !pref('redoHint', '')) {
      setPref('redoHint', '1');
      toastSafe('Undone. Tap with 3 fingers to redo.');
    }
    logLine(v, { event: 'gesture', kind });
  }
  window.fileInkGesture = kind => { if (kind === 'undo' || kind === 'redo') gesture(view, kind); };

  function pointerDown(v, ev) {
    if (v.disposed || !v.note) return;
    if (v.ws.readOnly) {
      if (ev.pointerType === 'touch') { isCanvas(v) ? touchStartCanvas(v, ev) : startPan(v, ev); }
      else if (isCanvas(v) && (ev.pointerType === 'mouse' || ev.pointerType === 'pen')) startMousePan(v, ev);
      return;
    }
    tapTrack(v, ev, 'down');
    if (ev.target.closest && ev.target.closest('.ink-sel-bar')) return; // the selection's buttons
    // Typing on the page: a tap in the text places the caret; a click or a
    // tap elsewhere ends the text and does nothing more; the pen goes on
    // writing (it always writes); a finger scrolls, the text still open.
    if (v.edit && ev.target === v.edit.ta) return;
    if (v.edit && ev.pointerType !== 'touch') {
      commitEdit(v);
      if (!(ev.pointerType === 'pen' && v.tool !== 'text')) { ev.preventDefault(); v.scroll.focus({ preventScroll: true }); return; }
    }
    if (isCanvas(v) && (
      (ev.pointerType === 'mouse' && (ev.button === 1 || ev.button === 2 || ((v.spacePan || v.tool === 'pan') && ev.button === 0)))
      || (v.tool === 'pan' && ev.pointerType === 'pen')
    )) {
      startMousePan(v, ev);
      return;
    }
    if (v.tool === 'text' && textDown(v, ev)) return;
    if (v.tool === 'lasso' && lassoDown(v, ev)) return;
    const now = performance.now();
    if (ev.pointerType === 'pen') {
      v.lastPen = now; notePen();
      // The pen wins over a hand that landed first and started to pan/zoom.
      if (v.pan || v.pinch || v.touches.size) {
        stopCanvasMotion(v);
        if (v.pan) { try { v.scroll.releasePointerCapture(v.pan.id); } catch {} v.pan = null; }
        for (const id of v.touches.keys()) { try { v.scroll.releasePointerCapture(id); } catch {} }
        v.touches.clear(); v.pinch = null; delete v.root.dataset.panning;
        if (isCanvas(v)) settleTiles(v);
        logTouch(v, 'pan stopped by the pen');
      }
      // The digitiser lost the pen for a few milliseconds: the same line goes on.
      const j = v.pending;
      if (j && now - j.at < JOIN_MS && Math.hypot(ev.clientX - j.x, ev.clientY - j.y) < JOIN_PX) {
        clearTimeout(j.timer); v.pending = null;
        ev.preventDefault();
        v.draw = j.d; v.draw.id = ev.pointerId; v.draw.joined = (v.draw.joined || 0) + 1;
        try { v.scroll.setPointerCapture(ev.pointerId); } catch {}
        addPoint(v, ev);
        return;
      }
    }
    if (v.draw) { if (ev.pointerType === 'touch') { ev.preventDefault(); logTouch(v, 'ignored while writing', ev); } return; } // one line at a time; a hand meanwhile is ignored
    const touch = ev.pointerType === 'touch';
    const big = touch && Math.max(ev.width || 0, ev.height || 0) > PALM_SIZE;
    const palm = touch && (big || now - v.lastPen < PALM_MS || (big && now - v.lastPen < PALM_BIG_MS));
    if (touch && palm) { ev.preventDefault(); logTouch(v, 'palm', ev); return; }
    // A finger writes only when asked to, and never on a device with a pen
    // (there, a touch on the page is a hand or a scroll/pan).
    const fingerWrites = v.finger && !penSeen() && now - v.lastPen > 4000;
    if (touch && !fingerWrites) { logTouch(v, 'scroll', ev); isCanvas(v) ? touchStartCanvas(v, ev) : startPan(v, ev); return; }
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    ev.preventDefault();
    v.scroll.focus({ preventScroll: true });
    if (isCanvas(v)) { userMoved(v); broadcastView(v, true, true); }
    const erase = v.tool === 'eraser' || ev.button === 5 || (ev.buttons & 32) === 32;
    const i = pageAt(v, ev.clientY);
    const rect = surfaceRect(v, i);
    const stage = v.scroll.getBoundingClientRect();
    const cam = isCanvas(v) ? { x: v.cam.x, y: v.cam.y, zoom: v.cam.zoom } : null;
    clearTimeout(v.settleTimer);
    finishPending(v);
    // The line keeps the pen it was started with, whatever is picked before it is finished.
    v.draw = { id: ev.pointerId, page: i, rect, stage, cam, erase, pts: [], t0: Date.now(), start: now, erased: [], last: null, kind: ev.pointerType, p: -1,
      pen: v.penId, color: v.color, width: v.width, brush: v.brush,
      box: { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity } };
    try { v.scroll.setPointerCapture(ev.pointerId); } catch {}
    addPoint(v, ev);
  }
  function pressureOf(ev) {
    if (ev.pointerType === 'mouse' || !(ev.pressure > 0)) return 0.5;
    return Math.max(0.01, Math.min(1, ev.pressure));
  }
  // Pens differ: the AINOTE's reports about 0.1 for ordinary writing, which
  // the width curve read as barely touching. This device's typical pressure
  // (the median of its recent lines) is learned and counts as 0.5.
  //
  // The middle of the last 15 lines' own medians, not a running average:
  // one unusual line (a hard-pressed brush stroke, a test that presses at
  // full force) must not thin the next ten. 0.5 and 1 exactly are what a
  // device without pressure, or injected input, reports: not a hand.
  let typicalP = Number(pref('pressure', '')) || 0;
  let pressHist = (() => { try { const a = JSON.parse(pref('pressures', '[]')); return Array.isArray(a) ? a.filter(x => x > 0 && x < 1).slice(-15) : []; } catch { return []; } })();
  if (!pressHist.length && typicalP) pressHist = [typicalP];
  function normP(p) { return Math.max(0.03, Math.min(1, 0.5 * p / (typicalP || 0.5))); }
  function learnP(raw) {
    const list = raw.filter(p => p > 0 && p < 0.999 && p !== 0.5).sort((a, b) => a - b);
    if (list.length < 3) return;
    pressHist.push(list[list.length >> 1]);
    if (pressHist.length > 15) pressHist.shift();
    const sorted = pressHist.slice().sort((a, b) => a - b);
    typicalP = Math.max(0.02, sorted[sorted.length >> 1]);
    setPref('pressures', JSON.stringify(pressHist.map(x => +x.toFixed(4))));
    setPref('pressure', typicalP.toFixed(4));
  }
  function normalise(pts, kind) {
    if (kind === 'mouse') return pts;
    const raw = [];
    for (let i = 2; i < pts.length; i += 3) raw.push(pts[i]);
    learnP(raw);
    for (let i = 2; i < pts.length; i += 3) pts[i] = normP(pts[i]);
    return pts;
  }
  // Keep raw device data separate from the smoothed centre line. Positions
  // are relative to the first point, so a lasso move is lossless.
  function recordSample(d,x,y,p,ms,tilt=-1,azimuth=-1,twist=-1) {
    if (!d.samples) { d.samples=[]; d.sx=x; d.sy=y; }
    const a=d.samples;
    if (a.length>=65536*F.STRIDE) return;
    const time=Math.max(a.length?a[a.length-4]:0, Math.min(86400000,Math.round(ms)||0));
    a.push(Math.round((x-d.sx)*10),Math.round((y-d.sy)*10),Math.round(p*1000),time,tilt,azimuth,twist);
    d.tilt=tilt; d.azimuth=azimuth;
  }
  function addPoint(v, ev) {
    const d = v.draw;
    const list = typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : [];
    for (const c of (list.length ? list : [ev])) {
      const [x, y] = toWorld(v, d.rect, c.clientX, c.clientY, d.cam || v.cam);
      const p = d.kind==='pen' && c.pressure===0 && d.pts.length ? d.pts.at(-1) : pressureOf(c);
      if (!d.erase && d.kind==='pen') {
        d.firstTime ??= c.timeStamp;
        const tx = Math.tan((c.tiltX || 0)*Math.PI/180), ty = Math.tan((c.tiltY || 0)*Math.PI/180);
        const tilt = tx || ty ? Math.round(Math.atan(Math.hypot(tx,ty))*180/Math.PI) : -1;
        const az = tilt<0 ? -1 : (360+Math.round(Math.atan2(ty,tx)*180/Math.PI))%360;
        recordSample(d,x,y,p,c.timeStamp-d.firstTime,tilt,az,c.twist || -1);
        if (tilt>0) v.tiltSeen=true;
      }
      if (d.last) {
        const dx = (x - d.last[0]) * v.scale, dy = (y - d.last[1]) * v.scale;
        if (dx * dx + dy * dy < 0.25) { d.pts[d.pts.length - 1] = p; continue; } // under half a pixel: the same place
      }
      if (d.erase) {
        // Along the whole move, not only where the events landed: a quick
        // swipe of the eraser still crosses every line in its way.
        const radius = eraseRadius(v);
        const [lx, ly] = d.last || [x, y];
        const steps = Math.max(1, Math.ceil(Math.hypot(x - lx, y - ly) / (radius * 0.8)));
        for (let k = 1; k <= steps; k++) eraseNear(v, d.page, lx + (x - lx) * k / steps, ly + (y - ly) * k / steps, d.erased);
      } else {
        motion(d,x,y,c.timeStamp);
        liveSegment(v, d, c.clientX, c.clientY, p);
      }
      d.pts.push(x, y, p);
      d.last = [x, y, c.clientX, c.clientY];
    }
    if (!d.erase) {
      predictTail(v, d, ev);
      if (v.live?.streaming) previewPoints(v, d, ev.type === 'pointerup');
    }
    if (d.last) {
      // Wet pen strokes already carry exact tip coordinates to viewers; only
      // emit a separate cursor packet for erasers or when wet streaming is off.
      if (!d.erase && v.live?.streaming) {
        clearTimeout(v.cursorOffTimer); v.cursorOffTimer = 0;
        if (v.localCursor) { v.localCursor = null; paintLocalCursor(v); }
        v.cursorSentKey = 'wet';
      } else {
        const tool = d.erase ? 'eraser' : 'pen';
        emitCursor(v, d.page, d.last[0], d.last[1], 'down', tool, { color: d.color, r: d.erase ? eraseRadius(v) : d.width, local: false });
      }
    }
  }
  function motion(d,x,y,time) {
    if (d.motionAt != null) {
      const step = Math.hypot(x-d.mx,y-d.my), dt = time-d.motionAt;
      d.distance=(d.distance||0)+step;
      if (dt>0) d.speed=.7*(d.speed??.4)+.3*Math.min(5,step/dt);
    }
    d.motionAt=time;d.mx=x;d.my=y;
  }
  // Share a small, overlapping segment, not the whole line so far. Work
  // only for another viewer. The final edit always uses all original points.
  function previewPoints(v, d, force) {
    const now = performance.now(), end = d.pts.length;
    if (end === d.sent || !end || (!force && d.sent && now - d.previewAt < 8)) return;
    const pts = [];
    for (let i = Math.max(0, (d.sent || 0) - 3, end - 384); i < end; i += 3) {
      const p = d.kind === 'mouse' ? 0.5 : (F.penOf(d).absolute || d.brush?.curve) ? d.pts[i+2] : normP(d.pts[i + 2]);
      pts.push(Math.round(d.pts[i] * 10) / 10, Math.round(d.pts[i + 1] * 10) / 10, Math.round(p * 1000) / 1000);
    }
    v.live.preview({ page: d.page, pts, start: !d.sent, pen: d.pen, color: d.color, w: d.width, brush: d.brush,
      tilt: d.tilt, azimuth: d.azimuth, speed:d.speed, distance:d.distance });
    d.sent = end; d.previewAt = now;
  }
  // Newer Android overlays can also hand over samples while drawing. Only
  // the first batch needs a layout read. Reject callbacks from a past view.
  window.fileInkPreview = (session, start, samples, tilt = -1, azimuth = -1) => {
    const v = view;
    if (!v || v.disposed || session !== v.previewId || !v.live?.streaming) return;
    if (!samples.length) {
      v.preview = null;
      if (v.cursorSentKey === 'wet') v.cursorSentKey = '';
      v.live.preview(null);
      return;
    }
    clearTimeout(v.cursorOffTimer); v.cursorOffTimer = 0;
    if (start) {
      if (v.localCursor) { v.localCursor = null; paintLocalCursor(v); }
      v.cursorSentKey = 'wet';
      const sc = getStageCache(v);
      const page = isCanvas(v) ? 0 : pageAt(v, samples[1] / 10 - sc.oy);
      const rect = isCanvas(v) ? sc.sr : surfaceRect(v, page);
      const cam = isCanvas(v) ? { x: v.cam.x, y: v.cam.y, zoom: v.cam.zoom } : null;
      v.preview = { page, ox: sc.ox, oy: sc.oy, rect, cam, pen: v.penId, color: v.color, width: v.width, brush: v.brush, kind: 'pen' };
      if (isCanvas(v)) { userMoved(v); broadcastView(v, true, true); }
    }
    const d = v.preview;
    if (!d || !d.rect.width || !d.rect.height) return;
    // Subsequent segments start with the previous endpoint.
    d.pts = []; d.sent = start ? 0 : 3;
    d.tilt = tilt; d.azimuth = azimuth;
    for (let k = 0; k < samples.length; k += 3) {
      const [x, y] = toWorld(v, d.rect, samples[k] / 10 - d.ox, samples[k + 1] / 10 - d.oy, d.cam || v.cam);
      if (start || k>0) motion(d,x,y,performance.now());
      d.pts.push(x, y, samples[k + 2] / 100 || 0.5);
    }
    previewPoints(v, d, true);
  };

  function updateWetCursor(v, m) {
    if (!m.pts || m.pts.length < 3) return;
    const n = m.pts.length, now = performance.now();
    let cur = v.remoteCursors.get(m.source);
    if (!cur) {
      cur = { page: m.page || 0, x: m.pts[n - 3], y: m.pts[n - 2], state: 'down', tool: 'pen', color: m.color || '', r: m.w || 2.6, trail: [], updatedAt: now, timer: 0, fromWet: true };
      v.remoteCursors.set(m.source, cur);
    } else {
      cur.page = m.page || 0; cur.x = m.pts[n - 3]; cur.y = m.pts[n - 2];
      cur.state = 'down'; cur.tool = 'pen'; cur.color = m.color || ''; cur.r = m.w || 2.6;
      cur.trail = []; cur.updatedAt = now; cur.fromWet = true;
    }
    clearTimeout(cur.timer);
    cur.timer = setTimeout(() => onPeerCursorOff(v, m.source), CURSOR_STALE_MS);
  }

  // Paged notes give each pen a layer on its page. The infinite board
  // shares one viewport-sized layer and keeps the current batches for
  // reprojection. Neither touches our own pen, saved layer, undo or drafts.
  function clearWet(v, source, release = false) {
    if (source == null) {
      for (const id of v.wet.keys()) clearWet(v, id, true);
      for (const st of v.wetCanvas.values()) clearTimeout(st.timer);
      v.wetCanvas.clear();
      for (const [src, rc] of v.remoteCursors) {
        if (rc.fromWet && rc.state === 'down') { clearTimeout(rc.timer); v.remoteCursors.delete(src); }
      }
      renderRemoteBoard(v);
      renderCursors(v);
      return;
    }
    let cursorCleared = false;
    const rc = v.remoteCursors.get(source);
    if (rc && rc.fromWet && rc.state === 'down') {
      clearTimeout(rc.timer);
      v.remoteCursors.delete(source);
      cursorCleared = true;
    }
    if (v.wetCanvas.has(source)) {
      const st = v.wetCanvas.get(source);
      clearTimeout(st.timer);
      v.wetCanvas.delete(source);
      renderRemoteBoard(v);
    }
    const layer = v.wet.get(source);
    if (layer) {
      layer.batches.length = layer.samples = 0;
      if (release) {
        clearTimeout(layer.timer); layer.canvas.remove(); v.wet.delete(source);
      } else layer.canvas.hidden = true;
    }
    if (cursorCleared) renderCursors(v);
  }
  function wetLine(v, m) {
    const board = isCanvas(v), pg = v.pages[m.page];
    const pens = board ? v.wetCanvas : v.wet;
    let st = pens.get(m.source);
    // Retire the old pen even when it moved to an off-screen page. Keep
    // its canvas for reuse only when it still belongs to the same page.
    const moved = !board && st && st.canvas.parentNode !== pg?.el;
    if (st && (m.start || moved)) {
      clearWet(v, m.source, moved);
      st = pens.get(m.source);
    }
    if (!board && (!pg?.backed || !pg.canvas.width)) return;
    if (!st) {
      st = { batches: [], painted: 0, samples: 0, timer: 0 };
      if (!board) {
        const canvas = document.createElement('canvas');
        canvas.className = 'ink-remote'; canvas.setAttribute('aria-hidden', 'true');
        canvas.hidden = true;
        canvas.width = pg.canvas.width; canvas.height = pg.canvas.height;
        const ctx = wetContext(canvas);
        ctx.scale(canvas.width / F.PAGE_W, canvas.height / F.PAGE_H);
        ctx.lineCap = ctx.lineJoin = 'round';
        pg.el.appendChild(canvas);
        st.canvas = canvas; st.ctx = ctx;
      }
      pens.set(m.source, st);
    }
    // Bound transient storage even if a frame stalls or a pen never lifts.
    // The final edit always arrives separately, with its own full path.
    if (st.samples >= 65536 || st.batches.length >= 8192) {
      const removed = st.batches.splice(0, Math.ceil(st.batches.length / 2));
      st.painted = Math.max(0, st.painted - removed.length);
      for (const b of removed) st.samples -= b.pts.length / 3;
    }
    st.batches.push(m);
    st.samples += m.pts.length / 3;
    clearTimeout(st.timer);
    st.timer = setTimeout(() => clearWet(v, m.source, true), 2000);
    updateWetCursor(v, m);
    scheduleRemoteFrame(v);
  }
  // The live line: raw samples, round ends, width from pressure as the
  // finished line will have it (smoothed the same way), so the settle is a
  // smoothing, not a jump.
  function liveSegment(v, d, cx, cy, p) {
    const ctx = v.ctx;
    if (!ctx) return;
    d.p = d.p < 0 ? p : d.p + (p - d.p) * 0.35;
    const x = cx - d.stage.left, y = cy - d.stage.top;
    if (d.last) { const dx = x - (d.last[2] - d.stage.left), dy = y - (d.last[3] - d.stage.top); if (dx * dx + dy * dy > 1) d.ang = Math.atan2(dy, dx); }
    const w = liveWidth(v, d);
    if (!d.styled) { d.styled = true; liveStyle(v, d); }
    ctx.fillStyle = ctx.strokeStyle = liveColor(v, d);
    const pen=F.penOf(d);
    if (media) ctx.globalAlpha = media.wet(pen,(pen.absolute || d.brush?.curve) ? d.p : normP(d.p),d.brush,d.tilt,d.speed,d.distance);
    else if (F.isLead(pen)) ctx.globalAlpha = F.leadDensity(d.p,d.brush,d.tilt);
    if (!d.last) { ctx.beginPath(); ctx.arc(x, y, w / 2, 0, Math.PI * 2); ctx.fill(); }
    else {
      ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.lineWidth = w;
      ctx.beginPath(); ctx.moveTo(d.last[2] - d.stage.left, d.last[3] - d.stage.top); ctx.lineTo(x, y); ctx.stroke();
    }
    v.liveDirty = true;
  }
  // Where the pen is about to be (the browser's own prediction), drawn on a
  // layer of its own and replaced at every sample: it hides about a frame
  // of delay. Not on e-ink, where every guess would stay as a ghost.
  function predictTail(v, d, ev) {
    if (!v.pctx || einkNow() || typeof ev.getPredictedEvents !== 'function' || !d.last) return;
    const c = v.pctx;
    if (v.tail) c.clearRect(v.tail.x0, v.tail.y0, v.tail.x1 - v.tail.x0, v.tail.y1 - v.tail.y0);
    v.tail = null;
    const pred = ev.getPredictedEvents();
    if (!pred.length) return;
    const w = liveWidth(v, d);
    let lx = d.last[2] - d.stage.left, ly = d.last[3] - d.stage.top;
    const box = { x0: lx, y0: ly, x1: lx, y1: ly };
    c.strokeStyle = liveColor(v, d); c.lineCap = 'round'; c.lineJoin = 'round'; c.lineWidth = w;
    c.beginPath(); c.moveTo(lx, ly);
    for (const pe of pred.slice(0, 3)) {
      lx = pe.clientX - d.stage.left; ly = pe.clientY - d.stage.top;
      c.lineTo(lx, ly);
      box.x0 = Math.min(box.x0, lx); box.y0 = Math.min(box.y0, ly); box.x1 = Math.max(box.x1, lx); box.y1 = Math.max(box.y1, ly);
    }
    c.stroke();
    v.tail = { x0: box.x0 - w - 2, y0: box.y0 - w - 2, x1: box.x1 + w + 2, y1: box.y1 + w + 2 };
  }
  function clearTail(v) {
    if (v.tail && v.pctx) v.pctx.clearRect(v.tail.x0, v.tail.y0, v.tail.x1 - v.tail.x0, v.tail.y1 - v.tail.y0);
    v.tail = null;
  }
  // The live line as the pen will look: its width curve (and a flat nib's
  // direction), its colour; a pencil or a highlighter see-through on the
  // live layer as a whole, so overlapping steps do not darken.
  function liveWidth(v, d) {
    const pen = F.penOf(d);
    const q = d.kind === 'mouse' ? .5 : (pen.absolute || d.brush?.curve) ? d.p : normP(d.p);
    const floor = d.brush?.curve && F.isLead(pen) ? .55 : einkNow() ? 1.6 : 1;
    return Math.max(floor, d.width * v.scale * F.nib(pen,q,d.ang || 0,d.brush,d.tilt,d.azimuth));
  }
  function liveColor(v, d = v) {
    const pen = F.PENS[d.pen || d.penId] || F.PENS.ballpoint;
    return displayColour(d.color) || (pen.fill === 'highlight' ? highlightColor(v) : inkColor(v));
  }
  function liveStyle(v, d) {
    const pen = F.penOf(d);
    const hl = pen.fill === 'highlight', light = lightPaper(v);
    v.ctx.globalAlpha = 1;
    for (const c of [v.canvas, v.predict]) {
      c.style.opacity = String(F.appearance(d).opacity * (pen.fill === 'grain' ? .8 : hl && !light ? .4 : 1));
      c.style.mixBlendMode = hl && light ? 'multiply' : '';
    }
  }
  function inkColor(v) {
    if (!v.inkColor) v.inkColor = getComputedStyle(v.root).getPropertyValue('--ink-pen').trim() || '#1d1f21';
    return v.inkColor;
  }
  function hoverMove(v, ev) {
    if (ev.buttons !== 0 || v.draw || v.pan || v.pinch || v.lasso || v.drag || !v.note) return;
    const isPen = ev.pointerType === 'pen';
    const isMouse = ev.pointerType === 'mouse';
    if (!isPen && !isMouse) return;
    const now = performance.now();
    if (isPen) v.lastPen = now;
    if (isPen && now - (v.nativeCursorAt || 0) < 250) return;
    if (v.lastHoverEv && v.lastHoverEv[0] === ev.clientX && v.lastHoverEv[1] === ev.clientY && now - v.lastHoverEv[2] < 20) return;
    v.lastHoverEv = [ev.clientX, ev.clientY, now];
    if ((isPen && (v.localHover || v.live?.cursorReady)) || (isMouse && v.live?.cursorReady)) {
      const sc = getStageCache(v);
      if (pointInCachedOverlay(sc, ev.clientX, ev.clientY)) { clearLocalCursor(v); return; }
      const page = isCanvas(v) ? 0 : pageAt(v, ev.clientY);
      const rect = isCanvas(v) ? sc.sr : surfaceRect(v, page);
      if (rect && rect.width && rect.height) {
        const [wx, wy] = toWorld(v, rect, ev.clientX, ev.clientY);
        const tool = v.tool;
        emitCursor(v, page, wx, wy, 'hover', tool, { color: v.color, r: tool === 'eraser' ? eraseRadius(v) : v.width, local: isPen });
      }
    }
  }
  function pointerMove(v, ev) {
    if (ev.pointerType === 'pen') v.lastPen = performance.now();
    if (v.gesture) tapTrack(v, ev, 'move');
    if (isCanvas(v) && v.touches.has(ev.pointerId)) return touchMoveCanvas(v, ev);
    if (v.pan && ev.pointerId === v.pan.id) return panMove(v, ev);
    if (v.lasso && ev.pointerId === v.lasso.id) return lassoMove(v, ev);
    if (v.drag && ev.pointerId === v.drag.id) return dragMove(v, ev);
    if (!v.draw || ev.pointerId !== v.draw.id) {
      hoverMove(v, ev);
      return;
    }
    if (ev.cancelable) ev.preventDefault();
    addPoint(v, ev);
  }
  function pointerUp(v, ev, cancelled = false) {
    if (v.gesture) tapTrack(v, ev, cancelled ? 'cancel' : 'up');
    if (v.textTap && ev.pointerId === v.textTap.id) {
      const T = v.textTap;
      v.textTap = null;
      if (isCanvas(v) && v.touches.has(ev.pointerId)) touchEndCanvas(v, ev, cancelled);
      else if (v.pan && ev.pointerId === v.pan.id) panEnd(v, ev);
      // A tap, not a scroll or pinch: the text goes there (on lift, which lets a
      // phone's keyboard open: a focus during a touch's down does not).
      if (!cancelled && !T.pinched && Math.hypot(ev.clientX - T.x, ev.clientY - T.y) < 12 && performance.now() - T.t < 900) placeText(v, ev.clientX, ev.clientY);
      return;
    }
    if (isCanvas(v) && v.touches.has(ev.pointerId)) return touchEndCanvas(v, ev, cancelled);
    if (v.pan && ev.pointerId === v.pan.id) return panEnd(v, ev);
    if (v.lasso && ev.pointerId === v.lasso.id) return lassoUp(v, ev, cancelled);
    if (v.drag && ev.pointerId === v.drag.id) return dragUp(v, ev, cancelled);
    const d = v.draw;
    if (!d || ev.pointerId !== d.id) return;
    if (!cancelled && !d.erase && ev.type === 'pointerup') addPoint(v, ev);
    v.draw = null;
    clearTail(v);
    if (!cancelled && (d.kind === 'pen' || d.kind === 'mouse') && d.last) {
      const tool = d.erase ? 'eraser' : v.tool;
      emitCursor(v, d.page, d.last[0], d.last[1], 'hover', tool, { color: v.color, r: tool === 'eraser' ? eraseRadius(v) : v.width, local: d.kind === 'pen', force: true });
    } else clearLocalCursor(v);
    if (d.erase) { finishErase(v, d.page, d.erased); return; }
    if (cancelled || !d.pts.length) { if (d.sent) v.live?.preview(null); settleLive(v, true); return; }
    d.end = performance.now();
    if (d.kind !== 'pen') return finishStroke(v, d);
    // Held a moment: if the pen lands again right here, it is the same line.
    const pend = v.pending = { d, at: d.end, x: ev.clientX, y: ev.clientY, timer: 0 };
    pend.timer = setTimeout(() => { if (v.pending === pend) { v.pending = null; finishStroke(v, d); } }, JOIN_MS);
  }
  function finishPending(v) {
    const j = v.pending;
    if (!j) return;
    clearTimeout(j.timer); v.pending = null;
    finishStroke(v, j.d);
  }
  // pen: the line's own pen (v.draw), or the view's (a line the app drew).
  function penStroke(pen, s) {
    const id = pen.pen || pen.penId;
    s.color = pen.color || '';
    if (F.validBrush(pen.brush)) s.brush = { ...pen.brush };
    if (pen.samples && F.validSamples(pen.samples)) s.samples = pen.samples;
    if (id && id !== 'ballpoint') s.pen = id;
    return s;
  }
  function finishStroke(v, d) {
    const dur = Math.round((d.end || performance.now()) - d.start);
    // One point, shorter than a person can tap: the digitiser's, not the hand's.
    if (d.pts.length === 3 && dur < TAP_MIN_MS) { if (d.sent) v.live?.preview(null); logStroke(v, d, 'page', { dropped: 'tap ' + dur + ' ms' }); settleLive(v, true); return; }
    const raw = d.pts.filter((_, i) => i % 3 === 2);
    const stroke = penStroke(d, { pts: F.settle((F.penOf(d).absolute || d.brush?.curve) ? d.pts : normalise(d.pts, d.kind), { minStep: 0.6 / v.scale, follow: d.brush?.smoothing }), w: d.width, t0: d.t0, dur });
    addStroke(v, d.page, stroke);
    logStroke(v, d, 'page', { raw, dur });
    settleLive(v);
  }

  // ---- the pen log (design/98): on while ~/notes/chattering/pen-log.md exists ----
  // What each line and each touch was, so delay and palms are measured, not
  // guessed: which path drew it, the samples, their pressure and rate.
  async function startLog(v) {
    try {
      const d = await (await fetch('/api/file/read?' + new URLSearchParams({ path: PEN_LOG }))).json();
      if (d.error || v.disposed) return;
      v.log = { text: d.text || '', lines: [], timer: 0 };
      const n = window.ChatteringInk;
      logLine(v, { event: 'open', note: v.ws.path.split('/').pop(), ua: navigator.userAgent, dpr: devicePixelRatio, secure: isSecureContext, rawupdate: RAW,
        app: !!n, appRegion: !!(n && n.setRegion), appStrokeDrawn: !!(n && n.strokeDrawn), framed: window.top !== window,
        appPen: !!nativeInk(), eink: einkNow(), scale: +v.scale.toFixed(3), typicalP,
        live: !!v.live, bridgePreview: v.bridgePreview, screens: v.sync?.screens });
    } catch {}
  }
  function logLine(v, o) {
    if (!v.log) return;
    v.log.lines.push(JSON.stringify({ at: new Date().toISOString().slice(11, 23), ...o }));
    clearTimeout(v.log.timer);
    v.log.timer = setTimeout(() => flushLog(v), 1500);
  }
  function flushLog(v) {
    const L = v.log;
    if (!L || !L.lines.length) return;
    L.text += L.lines.join('\n') + '\n'; L.lines = [];
    if (L.text.length > 400000) L.text = L.text.slice(-300000);
    postJson('/api/file/save', { path: PEN_LOG, text: L.text, actor: 'human', input: 'keyboard' }).catch(() => {});
  }
  function logTouch(v, what, ev) {
    if (!v.log) return;
    logLine(v, { event: 'touch', what, type: ev && ev.pointerType, w: ev && Math.round(ev.width || 0), h: ev && Math.round(ev.height || 0), sincePen: Math.round(performance.now() - v.lastPen) });
  }
  function logStroke(v, d, path, extra) {
    if (!v.log) return;
    const raw = extra.raw || [];
    const sorted = raw.slice().sort((a, b) => a - b);
    const n = window.ChatteringInk;
    let fast = null;
    try { fast = n && typeof n.fastNib === 'function' ? n.fastNib() : null; } catch {}
    logLine(v, { event: 'stroke', path, type: d.kind, samples: d.pts.length / 3, dur: extra.dur, dropped: extra.dropped,
      live: !!v.live?.ready, screens: v.sync?.screens, previousAckMs: v.sync?.lastAckMs, motion: !!v.live?.streaming && (path === 'page' || v.bridgePreview),
      rateHz: extra.dur ? Math.round(d.pts.length / 3 / extra.dur * 1000) : null, joined: d.joined || 0,
      p: sorted.length ? [sorted[0], sorted[sorted.length >> 1], sorted[sorted.length - 1]].map(x => +x.toFixed(3)) : null,
      typicalP: +(typicalP || 0).toFixed(3), fastNib: fast });
  }
  // The finished line is on its page; the live one goes once the page has
  // been shown (two frames: a low-latency layer can reach the screen before
  // the page does, and clearing it first would blink). A line started
  // meanwhile keeps the layer until it ends.
  function settleLive(v, now = false) {
    if (!v.liveDirty || !v.ctx) return;
    const clear = () => {
      if (v.draw || v.disposed) return;
      v.ctx.save(); v.ctx.setTransform(1, 0, 0, 1, 0, 0); v.ctx.clearRect(0, 0, v.canvas.width, v.canvas.height); v.ctx.restore();
      v.liveDirty = false;
    };
    if (now) return clear();
    requestAnimationFrame(() => requestAnimationFrame(clear));
  }

  function addStroke(v, page, stroke, { record = true } = {}) {
    v.note.pages[page].strokes.push(stroke);
    paintStroke(v, page, stroke);
    if (record) commit(v, { type: 'add', page, stroke });
    trailAfter(v, page);
  }
  // The last page has writing: a fresh one waits below.
  function trailAfter(v, page) {
    if (isCanvas(v)) return;
    if (page !== v.note.pages.length - 1 || F.isBlankPage(v.note.pages[page])) return;
    v.note.pages.push(F.blankPage());
    v.pagesEl.appendChild(pageEl(v, v.note.pages[v.note.pages.length - 1], v.note.pages.length - 1));
  }
  // About ten screen pixels around the eraser, never finer than the line.
  function eraseRadius(v) { return Math.max(6, 10 / v.scale); }
  // Erased lines leave the page at once; the canvas is painted again only
  // around them, a few times a second while the eraser moves.
  function eraseNear(v, page, x, y, into) {
    const list = v.note.pages[page].strokes, texts = v.note.pages[page].texts;
    const radius = eraseRadius(v);
    let hit = false;
    // A typed text goes whole, as a line does, when the eraser touches it.
    for (let i = texts.length - 1; i >= 0; i--) {
      const b = tbox(texts[i]);
      if (x < b.x0 - radius || x > b.x1 + radius || y < b.y0 - radius || y > b.y1 + radius) continue;
      into.push({ text: texts[i], index: i });
      texts.splice(i, 1);
      renderTexts(v, page);
    }
    if (isCanvas(v)) {
      const cands = gridQuery(v, x - radius - 8, y - radius - 8, x + radius + 8, y + radius + 8);
      for (let k = cands.length - 1; k >= 0; k--) {
        const s = cands[k];
        if (!F.hits(s, x, y, radius)) continue;
        const idx = list.indexOf(s);
        if (idx < 0) continue;
        list.splice(idx, 1);
        gridRemove(v, s);
        into.push({ stroke: s, index: idx });
        (v.eraseQ ||= []).push(s);
        hit = true;
      }
    } else {
      for (let i = list.length - 1; i >= 0; i--) {
        const s = list[i];
        const b = boxOf(s), pad = radius + Math.max(4,F.strokePad(s));
        if (x < b.x0 - pad || x > b.x1 + pad || y < b.y0 - pad || y > b.y1 + pad) continue;
        if (!F.hits(s, x, y, radius)) continue;
        list.splice(i, 1);
        into.push({ stroke: s, index: i });
        (v.eraseQ ||= []).push(s);
        hit = true;
      }
    }
    if (hit && !v.eraseRaf) v.eraseRaf = requestAnimationFrame(() => flushErase(v, page));
  }
  function flushErase(v, page) {
    v.eraseRaf = 0;
    const q = v.eraseQ || [];
    v.eraseQ = [];
    if (q.length) repaint(v, page, unionBox(q), { keepGrid: true });
  }
  function finishErase(v, page, items) {
    if (v.eraseRaf) { cancelAnimationFrame(v.eraseRaf); flushErase(v, page); }
    if (items.length) commit(v, { type: 'erase', page, items });
  }

  // ---- panning, zooming & wheel (pages scroll; infinite canvas 2D pan + pinch) ----
  function beginPinch(v) {
    if (v.touches.size !== 2) { v.pinch = null; return; }
    const it = v.touches.values();
    const a = it.next().value, b = it.next().value;
    if (!a || !b) return;
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    const dist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
    const sr = v.scroll.getBoundingClientRect();
    v.pinch = { dist, zoom: v.cam.zoom, wx: v.cam.x + (mx - sr.left) / v.cam.zoom, wy: v.cam.y + (my - sr.top) / v.cam.zoom, sr, moved: false };
    v.pan = null;
  }
  function touchStartCanvas(v, ev) {
    ev.preventDefault();
    stopCanvasMotion(v);
    settleLive(v, true);
    v.touches.set(ev.pointerId, { x: ev.clientX, y: ev.clientY, t: performance.now() });
    try { v.scroll.setPointerCapture(ev.pointerId); } catch {}
    v.root.dataset.panning = '1';
    if (v.touches.size === 1) {
      v.pinch = null;
      v.pan = { id: ev.pointerId, canvas: true, x: ev.clientX, y: ev.clientY, cx: v.cam.x, cy: v.cam.y, t: performance.now(), lt: performance.now(), vx: 0, vy: 0, moved: false };
    } else if (v.touches.size === 2) {
      if (v.textTap) v.textTap.pinched = true;
      beginPinch(v);
    } else {
      // Three fingers: reserved for 3-finger Redo tap — never pan or zoom.
      if (v.textTap) v.textTap.pinched = true;
      v.pan = null;
      if (v.pinch) { const had = v.pinch.moved; v.pinch = null; if (had) settleTiles(v); }
    }
  }
  function touchMoveCanvas(v, ev) {
    if (ev.cancelable) ev.preventDefault();
    v.touches.set(ev.pointerId, { x: ev.clientX, y: ev.clientY, t: performance.now() });
    if (v.touches.size >= 3) return;
    if (v.pinch && v.touches.size === 2) {
      const it = v.touches.values();
      const a = it.next().value, b = it.next().value;
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const dist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
      const ratio = Math.pow(dist / v.pinch.dist, PINCH_POWER);
      const nextZoom = clamp(v.pinch.zoom * ratio, ZOOM_MIN, ZOOM_MAX);
      const nx = v.pinch.wx - (mx - v.pinch.sr.left) / nextZoom;
      const ny = v.pinch.wy - (my - v.pinch.sr.top) / nextZoom;
      if (!v.pinch.moved && (Math.abs(dist - v.pinch.dist) > 10 || Math.hypot((nx - v.cam.x) * nextZoom, (ny - v.cam.y) * nextZoom) > 10)) {
        v.pinch.moved = true;
        beginGpuZoom(v);
        userMoved(v);
      }
      if (v.pinch.moved) setCamera(v, nx, ny, nextZoom, { user: true, zooming: true });
      return;
    }
    const p = v.pan;
    if (!p || !p.canvas || p.id !== ev.pointerId) return;
    const dx = ev.clientX - p.x, dy = ev.clientY - p.y;
    if (!p.moved && Math.hypot(dx, dy) > 4) { p.moved = true; userMoved(v); }
    if (!p.moved) return;
    const now = performance.now();
    const nx = p.cx - dx / v.cam.zoom, ny = p.cy - dy / v.cam.zoom;
    const dt = now - p.lt;
    if (dt > 0) {
      p.vx = 0.65 * p.vx + 0.35 * ((nx - v.cam.x) / dt);
      p.vy = 0.65 * p.vy + 0.35 * ((ny - v.cam.y) / dt);
    }
    p.lt = now;
    setCamera(v, nx, ny, v.cam.zoom, { user: true });
    if (v.live?.cursorReady) {
      const [wx, wy] = toWorld(v, v.scroll.getBoundingClientRect(), ev.clientX, ev.clientY);
      emitCursor(v, 0, wx, wy, 'down', 'pan', { local: false });
    }
  }
  function touchEndCanvas(v, ev, cancelled) {
    v.touches.delete(ev.pointerId);
    try { v.scroll.releasePointerCapture(ev.pointerId); } catch {}
    if (v.touches.size >= 3) return;
    if (v.touches.size === 2) { if (v.pinch) beginPinch(v); return; }
    if (v.touches.size === 1) {
      const wasPinch = !!(v.pinch && v.pinch.moved);
      v.pinch = null;
      if (wasPinch || v.gpuZoom) settleTiles(v);
      const [remId, rem] = v.touches.entries().next().value;
      v.pan = { id: remId, canvas: true, x: rem.x, y: rem.y, cx: v.cam.x, cy: v.cam.y, t: performance.now(), lt: performance.now(), vx: 0, vy: 0, moved: wasPinch };
      return;
    }
    delete v.root.dataset.panning;
    clearLocalCursor(v);
    if (v.pinch) {
      const moved = v.pinch.moved;
      v.pinch = null;
      if (moved || v.gpuZoom) { settleTiles(v); broadcastView(v, true, true); }
      return;
    }
    const p = v.pan; v.pan = null;
    if (!p || !p.moved) return;
    broadcastView(v, true, true);
    if (cancelled || einkNow() || performance.now() - (p.lt || 0) > 80 || Math.hypot(p.vx, p.vy) * v.cam.zoom < 0.25) return;
    let vx = p.vx, vy = p.vy, last = performance.now();
    const step = t => {
      v.inertiaRaf = 0;
      if (v.disposed || v.pan || v.pinch || v.draw || v.touches.size) return;
      const dt = Math.min(40, t - last); last = t;
      setCamera(v, v.cam.x + vx * dt, v.cam.y + vy * dt, v.cam.zoom, { user: true, inertia: true });
      const decay = Math.pow(0.994, dt);
      vx *= decay; vy *= decay;
      if (Math.hypot(vx, vy) * v.cam.zoom > 0.025) v.inertiaRaf = requestAnimationFrame(step);
      else broadcastView(v, true, true);
    };
    v.inertiaRaf = requestAnimationFrame(step);
  }
  function startMousePan(v, ev) {
    ev.preventDefault();
    stopCanvasMotion(v);
    settleLive(v, true);
    userMoved(v);
    v.pan = { id: ev.pointerId, canvas: true, mouse: true, kind: ev.pointerType, right: ev.button === 2, x: ev.clientX, y: ev.clientY, cx: v.cam.x, cy: v.cam.y, t: performance.now(), lt: performance.now(), vx: 0, vy: 0, moved: true };
    v.root.dataset.panning = '1';
    try { v.scroll.setPointerCapture(ev.pointerId); } catch {}
    const [wx, wy] = toWorld(v, v.scroll.getBoundingClientRect(), ev.clientX, ev.clientY);
    emitCursor(v, 0, wx, wy, 'down', 'pan', { local: false, force: true });
  }
  function wheelCanvas(v, ev) {
    if (!isCanvas(v) || v.disposed || !v.note) return;
    if (ev.target.closest && ev.target.closest('.ink-pop')) return;
    ev.preventDefault();
    const mult = ev.deltaMode === 1 ? 40 : ev.deltaMode === 2 ? (v.boardH || 600) : 1;
    let dx = ev.deltaX * mult, dy = ev.deltaY * mult;
    userMoved(v);
    if (ev.ctrlKey || ev.metaKey) {
      const factor = Math.exp(-dy * WHEEL_ZOOM_GAIN);
      zoomAt(v, ev.clientX, ev.clientY, v.cam.zoom * factor, { user: true, zooming: true });
    } else {
      if (v.gpuZoom) settleTiles(v);
      if (ev.shiftKey && !dx) { dx = dy; dy = 0; }
      setCamera(v, v.cam.x + dx / v.cam.zoom, v.cam.y + dy / v.cam.zoom, v.cam.zoom, { user: true });
    }
    clearTimeout(v.wheelTimer);
    v.wheelTimer = setTimeout(() => { if (!v.disposed && isCanvas(v)) broadcastView(v, true, true); }, 140);
  }
  function startPan(v, ev) {
    if (v.pan) return; // a second finger rides along with the first
    ev.preventDefault();
    settleLive(v, true);
    v.pan = { id: ev.pointerId, y: ev.clientY, x: ev.clientX, top: v.scroll.scrollTop, left: v.scroll.scrollLeft, t: performance.now(), vy: 0 };
    try { v.scroll.setPointerCapture(ev.pointerId); } catch {}
  }
  function panMove(v, ev) {
    const p = v.pan, now = performance.now();
    if (p.canvas) {
      if (ev.cancelable) ev.preventDefault();
      setCamera(v, p.cx - (ev.clientX - p.x) / v.cam.zoom, p.cy - (ev.clientY - p.y) / v.cam.zoom, v.cam.zoom, { user: true });
      p.lt = now;
      if (v.live?.cursorReady) {
        const [wx, wy] = toWorld(v, v.scroll.getBoundingClientRect(), ev.clientX, ev.clientY);
        emitCursor(v, 0, wx, wy, 'down', 'pan', { local: false });
      }
      return;
    }
    const dy = ev.clientY - p.y;
    const before = v.scroll.scrollTop;
    v.scroll.scrollTop = p.top - dy;
    v.scroll.scrollLeft = p.left - (ev.clientX - p.x);
    const dt = now - (p.lt || p.t);
    if (dt > 0) p.vy = 0.7 * p.vy + 0.3 * ((v.scroll.scrollTop - before) / dt);
    p.lt = now;
  }
  function panEnd(v, ev) {
    const p = v.pan; v.pan = null;
    if (p.canvas) {
      delete v.root.dataset.panning;
      if (p.right) { v.suppressCtx = true; setTimeout(() => { v.suppressCtx = false; }, 150); }
      broadcastView(v, true, true);
      if (ev && (p.kind === 'pen' || p.kind === 'mouse')) {
        const [wx, wy] = toWorld(v, v.scroll.getBoundingClientRect(), ev.clientX, ev.clientY);
        emitCursor(v, 0, wx, wy, 'hover', v.tool, { color: v.color, r: v.width, local: p.kind === 'pen', force: true });
      } else clearLocalCursor(v);
      return;
    }
    // A flick keeps going and slows down; e-ink scrolls exactly as far as the finger.
    if (einkNow() || Math.abs(p.vy) < 0.3 || performance.now() - (p.lt || 0) > 80) return;
    let vy = p.vy, last = performance.now();
    const step = t => {
      if (v.disposed || v.pan || v.draw) return;
      const dt = t - last; last = t;
      v.scroll.scrollTop += vy * dt;
      vy *= Math.pow(0.995, dt);
      if (Math.abs(vy) > 0.02) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  // ---- keys ----
  // Keys type (design/103). A letter is never a tool: the tools are on Alt,
  // by key position so every layout finds them (W pen, E eraser, S select,
  // T text; L and P are the app's).
  const MAC = /Mac|iP(hone|ad|od)/.test(navigator.platform || navigator.userAgent || '');
  function typesText(ev) {
    if (ev.isComposing || ev.metaKey || ev.key === ' ') return false;
    if (ev.ctrlKey && !ev.altKey) return false;         // a command (Ctrl+Alt is AltGr: it types)
    if (ev.altKey && !ev.ctrlKey && !MAC) return false; // Alt+letter is a command off a Mac
    return Array.from(ev.key).length === 1 || ev.key === 'Dead';
  }
  const ALT_TOOLS = { KeyW: 'pen', KeyE: 'eraser', KeyS: 'lasso', KeyT: 'text' };
  function keyUp(v, ev) {
    if (ev.code === 'Space' && v.spacePan) { v.spacePan = false; delete v.root.dataset.spacePan; }
  }
  function keyDown(v, ev) {
    if (v.lab) return;
    if (ev.target.closest && ev.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (v.converting) return;
    const mod = ev.ctrlKey || ev.metaKey;
    const k = ev.key.toLowerCase();
    // Canvas navigation shortcuts work in both writable and read-only views.
    if (isCanvas(v)) {
      if (ev.code === 'Space' && !mod && !ev.altKey && !(ev.target.closest && ev.target.closest('button'))) {
        ev.preventDefault(); ev.stopPropagation();
        if (!v.spacePan) { v.spacePan = true; v.root.dataset.spacePan = '1'; }
        return;
      }
      if (mod && (k === '=' || k === '+')) { ev.preventDefault(); ev.stopPropagation(); zoomStep(v, ZOOM_STEP); return; }
      if (mod && (k === '-' || k === '_')) { ev.preventDefault(); ev.stopPropagation(); zoomStep(v, 1 / ZOOM_STEP); return; }
      if (mod && k === '0') { ev.preventDefault(); ev.stopPropagation(); zoomReset(v); return; }
      if (ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.code === 'KeyH') { ev.preventDefault(); ev.stopPropagation(); closePops(v); setTool(v, v.tool === 'pan' ? 'pen' : 'pan'); return; }
      if (ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.code === 'KeyF') { ev.preventDefault(); ev.stopPropagation(); toggleFollow(v); return; }
      if (!mod && !ev.altKey && (k === 'arrowleft' || k === 'arrowright' || k === 'arrowup' || k === 'arrowdown')) {
        ev.preventDefault(); ev.stopPropagation();
        const step = 120 / v.cam.zoom;
        const dx = k === 'arrowleft' ? -step : k === 'arrowright' ? step : 0;
        const dy = k === 'arrowup' ? -step : k === 'arrowdown' ? step : 0;
        userMoved(v);
        setCamera(v, v.cam.x + dx, v.cam.y + dy, v.cam.zoom, { user: true, settle: true });
        return;
      }
      if (!mod && !ev.altKey && (k === 'pagedown' || k === 'pageup')) {
        ev.preventDefault(); ev.stopPropagation();
        userMoved(v);
        setCamera(v, v.cam.x, v.cam.y + (k === 'pagedown' ? 1 : -1) * (v.boardH || 600) * 0.85 / v.cam.zoom, v.cam.zoom, { user: true, settle: true });
        return;
      }
    }
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.code === 'KeyR') {
      ev.preventDefault(); ev.stopPropagation(); closePops(v);
      const pg = v.note?.pages[visiblePage(v)];
      if (!v.semOpen && pg && !String(pg.text || '').trim() && !pg.semantics && pg.strokes.length) readInkAction(v, { mode: 'page' });
      else toggleSemPanel(v);
      return;
    }
    if (k === 'escape' && v.semOpen) { ev.preventDefault(); ev.stopPropagation(); closeSemPanel(v); return; }
    if (v.ws.readOnly) return;
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.code === 'KeyB') {
      ev.preventDefault(); ev.stopPropagation(); closePops(v);
      tidyStrokesAction(v, { scope: v.sel && v.sel.list.length ? 'selection' : 'page' });
      return;
    }
    if (k === 'escape' && v.tidy) { ev.preventDefault(); ev.stopPropagation(); closeTidyBar(v, true); return; }
    const typed = ev.target.closest && ev.target.closest('.ink-typed [data-ink-typed]');
    const altTool = ev.altKey && !ev.ctrlKey && !ev.metaKey && ALT_TOOLS[ev.code];
    let done = true;
    if (altTool === 'pen') pickSlot(v, v.tool === 'pen' ? (v.slot + 1) % 3 : v.slot);
    else if (altTool) { closePops(v); setTool(v, altTool); }
    else if (mod && k === 'z' && !ev.shiftKey) undo(v);
    else if (mod && ((k === 'z' && ev.shiftKey) || k === 'y')) redo(v);
    else if (mod && k === 's') save(v);
    else if (k === 'escape' && closePops(v)) {}
    else if (typed && !mod && (k === 'enter' || k === 'f2')) editFocused(v, typed);
    else if (typed && !mod && !v.sel && (k === 'delete' || k === 'backspace')) removeFocused(v, typed);
    else if (!mod && v.sel && (k === 'delete' || k === 'backspace')) deleteSel(v);
    else if (mod && k === 'c' && v.sel) copySel(v);
    else if (mod && k === 'x' && v.sel) { copySel(v); deleteSel(v); }
    else if (k === 'escape' && v.sel) clearSel(v);
    else if (!mod && !ev.altKey && (k === 'pagedown' || k === 'pageup')) { v.scroll.scrollBy({ top: (k === 'pagedown' ? 1 : -1) * v.scroll.clientHeight * 0.9 }); }
    else if (typesText(ev) && !(ev.target.closest && ev.target.closest('.ink-pop'))) {
      // The key itself is not taken: focus moves to the text first, and the
      // browser types it there (dead keys and AltGr included).
      ev.stopPropagation();
      startTyping(v, typed);
      return;
    }
    else done = false;
    if (done) { ev.preventDefault(); ev.stopPropagation(); }
  }

  // ---- typed text on the page (design/103) ----
  // A block of text sits on the paper's ruling, under the ink, in the file
  // as an SVG text (ink-format.js). It is typed in a textarea laid exactly
  // where it will show; finished (Esc, a click away, the pen writing
  // elsewhere, focus leaving), it becomes one block, one undo step. While
  // it is being typed it is saved with the note as it stands, so nothing
  // typed waits for the end of the paragraph to be kept.
  const MARGIN = 60; // page units: the ruled lines' margins
  let measureCtx = null;
  function measurer(size) {
    measureCtx ||= document.createElement('canvas').getContext('2d');
    const font = `${size}px ${F.TEXT_FONT}`;
    return str => { measureCtx.font = font; return measureCtx.measureText(str).width; };
  }
  const textBoxes = new WeakMap();
  function tbox(b) {
    let q = textBoxes.get(b);
    if (!q) textBoxes.set(b, q = F.textBounds(b, measurer(b.size || F.TEXT_SIZE)));
    return q;
  }
  const newTextId = () => 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  function makeBlock(d, text) {
    return { id: d.id, x: d.x, y: d.y, w: d.w, size: d.size, lh: d.lh, text, lines: F.wrapText(text, d.w, measurer(d.size)), t0: Date.now() };
  }
  function textEl(b) {
    const n = F.textNode(b);
    const el = document.createElementNS(SVGNS, 'text');
    for (const [a, val] of Object.entries(n.attrs)) el.setAttribute(a, val);
    for (const c of n.children) {
      const t = document.createElementNS(SVGNS, 'tspan');
      for (const [a, val] of Object.entries(c.attrs)) t.setAttribute(a, val);
      t.textContent = c.children.length ? c.children[0].text : '';
      el.appendChild(t);
    }
    // Reachable without a pointer: Tab to it, Enter changes it, Delete removes it.
    el.setAttribute('tabindex', '0');
    el.setAttribute('role', 'button');
    el.setAttribute('aria-label', 'Typed text: ' + b.text.slice(0, 160) + '. Enter to change it, Delete to remove it.');
    return el;
  }
  function renderTexts(v, i) {
    const pg = v.pages[i], page = v.note && v.note.pages[i];
    if (!pg || !pg.typed || !page) return;
    const out = [];
    page.texts.forEach((b, k) => {
      if (v.edit && v.edit.page === i && b.id === v.edit.draft.id) return; // in its textarea
      if (v.sel && v.sel.page === i && v.sel.texts && v.sel.texts.has(b)) return; // in the selection's layer
      const el = textEl(b);
      el.dataset.k = String(k);
      out.push(el);
    });
    pg.typed.replaceChildren(...out);
  }
  // On a canvas (the selection's layer, the picture of a selection).
  function drawText(ctx, b, color) {
    ctx.save();
    ctx.fillStyle = color;
    ctx.font = `${b.size || F.TEXT_SIZE}px ${F.TEXT_FONT}`;
    ctx.textBaseline = 'alphabetic';
    (b.lines && b.lines.length ? b.lines : [{ s: b.text }]).forEach((l, k) => ctx.fillText(l.s, b.x, b.y + k * (b.lh || 44)));
    ctx.restore();
  }
  function textAt(v, i, x, y) {
    const texts = v.note.pages[i].texts;
    for (let k = texts.length - 1; k >= 0; k--) {
      const q = tbox(texts[k]);
      if (x >= q.x0 - 8 && x <= q.x1 + 8 && y >= q.y0 - 4 && y <= q.y1 + 4) return texts[k];
    }
    return null;
  }
  // Where a text starting at (x, y) goes: on the ruling line there, as wide
  // as the page leaves it (unbounded on an infinite canvas).
  function spotAt(v, x, y) {
    if (isCanvas(v)) return { x, y: F.baselineAt(v.note.paper, y, { unbounded: true }), w: 560 };
    const lx = Math.max(16, Math.min(F.PAGE_W - 160, x));
    return { x: lx, y: F.baselineAt(v.note.paper, y), w: Math.max(120, F.PAGE_W - MARGIN - lx) };
  }
  const isDot = s => { const b = boxOf(s); return Math.max(b.x1 - b.x0, b.y1 - b.y0) < 7; };
  // Where typing goes when nothing says where: at a dot just tapped (the
  // last thing done, under ten seconds ago: it was a tap to place the
  // text, so it gives way to it), else under what is written on the page
  // in view, at the left margin; past the page's last line, the next page.
  function typeSpot(v) {
    const last = v.undo[v.undo.length - 1];
    if (last && last.type === 'add' && isDot(last.stroke) && Date.now() - (last.stroke.t0 || 0) < 10000 && v.note.pages[last.page]?.strokes.includes(last.stroke)) {
      return { page: last.page, ...spotAt(v, last.stroke.pts[0], last.stroke.pts[1]), dot: last };
    }
    if (isCanvas(v)) {
      const page = v.note.pages[0], lh = F.ruleOf(v.note.paper).step, z = v.cam.zoom;
      const vw = (v.boardW || v.scroll.clientWidth || 800) / z, vh = (v.boardH || v.scroll.clientHeight || 600) / z;
      const vx0 = v.cam.x, vy0 = v.cam.y, vx1 = vx0 + vw, vy1 = vy0 + vh;
      let bottom = -Infinity;
      for (const st of gridQuery(v, vx0, vy0, vx1, vy1)) {
        const b = boxOf(st);
        if (b.y1 >= vy0 && b.y0 <= vy1) bottom = Math.max(bottom, b.y1);
      }
      for (const b of page.texts) {
        const q = tbox(b);
        if (q.x1 >= vx0 && q.x0 <= vx1 && q.y1 >= vy0 && q.y0 <= vy1) bottom = Math.max(bottom, q.y1);
      }
      const x = vx0 + Math.min(60 / z, vw * 0.1);
      const y = bottom > -Infinity && bottom + lh * 1.5 < vy1 ? bottom + F.TEXT_ASCENT * lh + 4 : vy0 + Math.min(80 / z, vh * 0.15);
      const w = Math.max(240, Math.min(640, vw - 120 / z));
      return { page: 0, x, y: F.baselineAt(v.note.paper, y, { unbounded: true }), w };
    }
    let i = visiblePage(v);
    const page = v.note.pages[i], lh = F.ruleOf(v.note.paper).step;
    let bottom = -Infinity;
    for (const st of page.strokes) bottom = Math.max(bottom, boxOf(st).y1);
    for (const b of page.texts) bottom = Math.max(bottom, tbox(b).y1);
    let y = bottom === -Infinity ? 0 : bottom + F.TEXT_ASCENT * lh + 2; // the next line clear of it
    if (y > F.PAGE_H - 60) { i = Math.min(i + 1, v.note.pages.length - 1); y = 0; if (i === v.note.pages.length - 1) trailAfter(v, i); }
    return { page: i, x: MARGIN, y: F.baselineAt(v.note.paper, y), w: F.PAGE_W - 2 * MARGIN };
  }
  // Paste (Ctrl+V, a menu): text from the clipboard is typed text where
  // typing would go (on an empty note, the typed note); otherwise the lines
  // copied in a note, in the middle of the page on screen. The clipboard's
  // own text wins: copying lines here puts a picture there, never text, so
  // text in it was copied after.
  function pasteEvent(v, ev) {
    if (v.disposed || !v.note || v.converting || v.ws.readOnly) return;
    if (ev.target.closest && ev.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    const text = ev.clipboardData ? ev.clipboardData.getData('text/plain') : '';
    if (text && text.trim()) {
      ev.preventDefault();
      if (v.tool !== 'text' && F.isBlankNote(v.note) && !v.edit) return toTyped(v, text);
      const at = typeSpot(v);
      startEdit(v, at.page, null, at);
      if (v.edit) { v.edit.ta.value = text.replace(/\r\n?/g, '\n'); v.edit.ta.setSelectionRange(v.edit.ta.value.length, v.edit.ta.value.length); editInput(v); }
      return;
    }
    const c = readClip();
    if (!c) return;
    ev.preventDefault();
    const i = visiblePage(v), r = surfaceRect(v, i), s2 = v.scroll.getBoundingClientRect();
    const [cx, cy] = toWorld(v, r, s2.left + s2.width / 2, s2.top + s2.height / 2);
    setTool(v, 'lasso');
    paste(v, i, cx - c.w / 2, cy - c.h / 2);
  }
  function startTyping(v, focused) {
    if (focused) return editFocused(v, focused); // the key goes at the end of that text
    // An empty note is not a page yet: typing makes it a typed note. The
    // Text tool, chosen on purpose, keeps the text on the page.
    if (v.tool !== 'text' && F.isBlankNote(v.note) && !v.edit) return toTyped(v);
    if (v.edit) { v.edit.ta.focus({ preventScroll: true }); return; } // the key goes to the open text
    const at = typeSpot(v);
    startEdit(v, at.page, null, at);
  }
  // The Text tool: a tap places text (a finger's drag still scrolls/pans).
  function textDown(v, ev) {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return true;
    const touch = ev.pointerType === 'touch';
    if (touch && (Math.max(ev.width || 0, ev.height || 0) > PALM_SIZE || performance.now() - v.lastPen < PALM_MS)) { ev.preventDefault(); return true; }
    if (ev.pointerType === 'pen') { v.lastPen = performance.now(); notePen(); }
    v.textTap = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, t: performance.now(), pinched: false };
    if (touch) { isCanvas(v) ? touchStartCanvas(v, ev) : startPan(v, ev); return true; }
    ev.preventDefault();
    try { v.scroll.setPointerCapture(ev.pointerId); } catch {}
    return true;
  }
  function placeText(v, cx, cy) {
    const i = pageAt(v, cy), rect = surfaceRect(v, i);
    const [x, y] = toWorld(v, rect, cx, cy);
    if (!isCanvas(v) && (y < 0 || y > F.PAGE_H)) return;
    const hit = textAt(v, i, x, y);
    if (hit) startEdit(v, i, hit);
    else startEdit(v, i, null, spotAt(v, x, y));
  }
  function startEdit(v, i, block, spot = null) {
    if (v.disposed || !v.note) return;
    commitEdit(v);
    closePops(v);
    if (v.sel) clearSel(v);
    const draft = block ? { ...block }
      : { id: newTextId(), x: spot.x, y: spot.y, w: spot.w, size: F.TEXT_SIZE, lh: F.ruleOf(v.note.paper).step, text: '' };
    const ta = document.createElement('textarea');
    ta.className = 'ink-type';
    ta.value = draft.text;
    ta.rows = 1;
    ta.spellcheck = true;
    ta.setAttribute('aria-label', isCanvas(v) ? 'Typed text on canvas. Esc when done.' : `Typed text on page ${i + 1}. Esc when done.`);
    v.pages[i].el.appendChild(ta);
    const E = v.edit = { page: i, block: block || null, current: block || null, draft, ta, dot: (spot && spot.dot) || null, moving: false };
    // The tap that placed the text gives way to it (back if nothing is typed).
    if (E.dot) {
      const list = v.note.pages[E.dot.page].strokes, k = list.indexOf(E.dot.stroke);
      if (k >= 0) { list.splice(k, 1); repaint(v, E.dot.page, boxOf(E.dot.stroke)); }
      if (v.undo[v.undo.length - 1] === E.dot) v.undo.pop();
      changed(v, E.dot.page);
    }
    placeEdit(v);
    renderTexts(v, i);
    ta.addEventListener('input', () => editInput(v));
    ta.addEventListener('keydown', ev => {
      if (ev.key === 'Escape' || ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter')) {
        ev.preventDefault(); ev.stopPropagation();
        commitEdit(v);
        v.scroll.focus({ preventScroll: true });
      }
    });
    // Focus leaving the text ends it; the window losing focus (another app,
    // another tab) does not: the text is still open when the person is back.
    ta.addEventListener('blur', () => setTimeout(() => { if (v.edit === E && !E.moving && document.activeElement !== ta) commitEdit(v); }, 0));
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(ta.value.length, ta.value.length);
    if (!isCanvas(v)) try { ta.scrollIntoView({ block: 'nearest' }); } catch {}
    paintEmpty(v);
    holesSoon(v);
  }
  function placeEdit(v) {
    const E = v.edit;
    if (!E) return;
    const d = E.draft;
    if (isCanvas(v)) {
      const k = v.cam.zoom;
      Object.assign(E.ta.style, {
        left: (d.x - v.cam.x) * k + 'px',
        top: (d.y - F.TEXT_ASCENT * d.lh - v.cam.y) * k + 'px',
        width: d.w * k + 'px',
        fontSize: d.size * k + 'px',
        lineHeight: d.lh * k + 'px',
        fontFamily: F.TEXT_FONT,
      });
    } else {
      const k = v.pageW / F.PAGE_W;
      Object.assign(E.ta.style, { left: d.x * k + 'px', top: (d.y - F.TEXT_ASCENT * d.lh) * k + 'px', width: d.w * k + 'px',
        fontSize: d.size * k + 'px', lineHeight: d.lh * k + 'px', fontFamily: F.TEXT_FONT });
    }
    sizeEdit(v);
  }
  function sizeEdit(v) {
    const ta = v.edit && v.edit.ta;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = ta.scrollHeight + 'px';
    holesSoon(v);
  }
  // Keep the in-progress block in the same model as the strokes. The textarea
  // draws it here; other screens draw it like any text, even before blur.
  function editInput(v) {
    const E = v.edit;
    if (!E) return;
    sizeEdit(v);
    const value = E.ta.value.replace(/\s+$/, '');
    if (value === (E.current?.text || '')) return;
    const texts = v.note.pages[E.page].texts;
    const at = E.current ? texts.indexOf(E.current) : -1;
    if (at >= 0) { E.index = at; texts.splice(at, 1); }
    E.current = !value ? null : E.block?.text === value ? E.block : makeBlock(E.draft, value);
    if (E.current) texts.splice(E.index ?? texts.length, 0, E.current);
    changed(v, E.page);
  }
  // Finishing the text is one undo step, not another copy of the block.
  function commitEdit(v) {
    const E = v.edit;
    if (!E) return false;
    v.edit = null;
    E.ta.remove();
    const page = E.page;
    if (!E.current && E.dot) { // nothing typed after all: the tap's dot is back
      v.note.pages[E.dot.page].strokes.push(E.dot.stroke);
      paintStroke(v, E.dot.page, E.dot.stroke);
      v.undo.push(E.dot);
      changed(v, E.dot.page);
    }
    renderTexts(v, page);
    if (E.current !== E.block) {
      commit(v, { type: 'texts', page, from: E.block ? [E.block] : [], to: E.current ? [E.current] : [] });
      trailAfter(v, page);
    }
    paintEmpty(v);
    holesSoon(v);
    return true;
  }
  function focusedBlock(v, el) {
    const i = isCanvas(v) ? 0 : Number(el.closest('.ink-page')?.dataset.page);
    const b = Number.isFinite(i) && v.note.pages[i] ? v.note.pages[i].texts[Number(el.dataset.k)] : null;
    return b ? { i, b } : null;
  }
  function editFocused(v, el) {
    const f = focusedBlock(v, el);
    if (f) startEdit(v, f.i, f.b);
  }
  function removeFocused(v, el) {
    const f = focusedBlock(v, el);
    if (!f) return;
    const op = { type: 'texts', page: f.i, from: [f.b], to: [] };
    apply(v, op, false);
    commit(v, op);
    offerUndo(v, { type: 'erase', items: [{ text: f.b }] });
    v.scroll.focus({ preventScroll: true });
  }

  // ---- an empty note: by pen, or by keyboard? (design/103) ----
  // Until something is on it, a note has not chosen. The page says so, and
  // the first key typed (or "Type instead", for a keyboard on screen) makes
  // it a typed note: notes.js turns the empty file into Markdown and opens
  // it, and what was typed meanwhile lands there, caret and all.
  // The words on the page take no taps (the pen writes over them, and they
  // go); the button is in the toolbar, never over the writing area, where
  // it would be a hole in the app's fast pen (an older app gives the whole
  // area back to the slow page while anything covers it).
  function paintEmpty(v) {
    if (v.disposed || !v.note || !v.pages[0]) return;
    const show = F.isBlankNote(v.note) && !v.edit && !v.converting && !!window.Notes;
    const btn = v.root.querySelector('#inkTypeNote');
    if (btn && btn.hidden === show) btn.hidden = !show;
    if (!show) { if (v.emptyEl) { v.emptyEl.remove(); v.emptyEl = null; } return; }
    if (v.emptyEl && v.pages[0].el.contains(v.emptyEl)) return;
    v.emptyEl?.remove();
    const el = document.createElement('p');
    el.className = 'ink-empty';
    el.setAttribute('aria-hidden', 'true'); // the toolbar's button and the page's label say it
    el.textContent = (penSeen() ? 'Write with your pen' : 'Write with the mouse or a pen') + ', or start typing: the note becomes a typed note.';
    v.pages[0].el.appendChild(el);
    v.emptyEl = el;
  }
  function toTyped(v, initial = '') {
    if (v.ws.readOnly || v.converting || v.disposed || !window.Notes) return false;
    v.converting = true;
    native(v, false);
    paintEmpty(v);
    // The text goes in a box of the page's own text, at the first line, at
    // once (focused now, inside the key press or the tap, so the key lands
    // in it and a phone's keyboard opens); the typed note takes it over.
    const r = surfaceRect(v, 0), lh = F.ruleOf(v.note.paper).step;
    const k = isCanvas(v) ? clamp(v.cam.zoom, 0.7, 1.4) : v.pageW / F.PAGE_W;
    const bridge = document.createElement('textarea');
    bridge.className = 'ink-type ink-bridge';
    bridge.setAttribute('aria-label', 'Your typed note');
    bridge.spellcheck = true;
    const bx = isCanvas(v) ? r.left + Math.min(60, r.width * 0.08) : r.left + MARGIN * k;
    const by = isCanvas(v) ? Math.max(0, r.top + 60) : Math.max(0, r.top + (F.baselineAt(v.note.paper, 0) - F.TEXT_ASCENT * lh) * k);
    const bw = isCanvas(v) ? Math.min(760, Math.max(240, r.width - 120)) : (F.PAGE_W - 2 * MARGIN) * k;
    Object.assign(bridge.style, { left: bx + 'px', top: by + 'px',
      width: bw + 'px', height: lh * k * 4 + 'px', fontSize: F.TEXT_SIZE * k + 'px', lineHeight: lh * k + 'px', fontFamily: F.TEXT_FONT });
    document.body.appendChild(bridge);
    if (initial) bridge.value = initial.replace(/\r\n?/g, '\n');
    bridge.focus({ preventScroll: true });
    bridge.setSelectionRange(bridge.value.length, bridge.value.length);
    Notes.toText(v.ws, bridge).then(ok => {
      if (ok || v.disposed) return;
      // It stayed a page (the note has writing now, or no connection): what
      // was typed goes on the page, nothing lost.
      const text = bridge.value;
      bridge.remove();
      v.converting = false;
      native(v, true);
      paintEmpty(v);
      if (!text) return;
      const at = typeSpot(v);
      startEdit(v, at.page, null, at);
      if (v.edit) { v.edit.ta.value = text; editInput(v); }
    });
    return true;
  }
  function keyHelp() {
    return [
      ['type', 'text on the canvas: at the dot you just tapped, else under the writing. On an empty note: a typed note instead'],
      ['esc · ' + modKey('enter', true), 'finish the text'],
      ['alt+w', 'pen; again: the next of your three pens'],
      ['alt+h', 'hand / pan tool (drag canvas without drawing)'],
      ['alt+e', 'eraser'],
      ['alt+s', 'select: circle lines and texts'],
      ['alt+t', 'text: tap where it goes, or a text to change it'],
      ['space+drag · wheel', 'pan the canvas (or Hand tool, middle/right drag, arrow keys)'],
      [modKey('+', true) + ' · ' + modKey('-', true) + ' · ' + modKey('0', true), 'zoom in · zoom out · 100% (or Ctrl+wheel / pinch)'],
      ['alt+f', 'toggle Follow on a live synced canvas'],
      ['alt+r', 'read handwriting / toggle recognized text panel'],
      ['alt+b', 'tidy handwriting (straighten baselines, slant & spacing)'],
      ['2-finger · 3-finger tap', 'undo · redo (touch / tablet)'],
      ['tab, then enter · delete', 'change · remove a typed text'],
      [modKey('z', true) + ' · ' + modKey('shift+z', true), 'undo · redo'],
      ['pgup pgdn', 'scroll / pan'],
    ];
  }

  // ---- undo, pages, paper ----
  function commit(v, op) {
    v.undo.push(op);
    if (v.undo.length > 500) v.undo.shift();
    v.redo = [];
    changed(v, op.page);
  }
  function apply(v, op, back) {
    if (op.type === 'restyle') {
      const list = v.note.pages[op.page].strokes, index = list.indexOf(back ? op.to : op.from);
      if (index < 0) return; // another pen removed it; never resurrect it
      list[index] = back ? op.from : op.to;
      repaint(v,op.page,unionBox([op.from,op.to]));
    } else if (op.type === 'add') {
      const list = v.note.pages[op.page].strokes;
      if (back) { const i = list.indexOf(op.stroke); if (i >= 0) list.splice(i, 1); repaint(v, op.page, boxOf(op.stroke)); }
      else { list.push(op.stroke); paintStroke(v, op.page, op.stroke); }
    } else if (op.type === 'erase') {
      // Lines and typed texts, each back at its place on undo.
      const list = v.note.pages[op.page].strokes, texts = v.note.pages[op.page].texts;
      const ss = op.items.filter(it => it.stroke), ts = op.items.filter(it => it.text);
      if (back) {
        for (const it of ss.slice().reverse()) list.splice(Math.min(it.index, list.length), 0, it.stroke);
        for (const it of ts.slice().reverse()) texts.splice(Math.min(it.index, texts.length), 0, it.text);
      } else {
        for (const it of ss) { const i = list.indexOf(it.stroke); if (i >= 0) list.splice(i, 1); }
        for (const it of ts) { const i = texts.indexOf(it.text); if (i >= 0) texts.splice(i, 1); }
      }
      if (ss.length) repaint(v, op.page, unionBox(ss.map(it => it.stroke)));
      if (ts.length) renderTexts(v, op.page);
    } else if (op.type === 'move') {
      // A move is the old lines out and new ones in (strokes are never
      // changed, design/98, so two devices still merge as sets); typed
      // texts the same way.
      const list = v.note.pages[op.page].strokes;
      const out = back ? op.to : op.from.map(it => it.stroke);
      for (const st of out) { const i = list.indexOf(st); if (i >= 0) list.splice(i, 1); }
      if (back) for (const it of op.from) list.splice(Math.min(it.index, list.length), 0, it.stroke);
      else list.push(...op.to);
      if (op.to.length || op.from.length) repaint(v, op.page, unionBox([...op.to, ...op.from.map(it => it.stroke)]));
      if ((op.tto && op.tto.length) || (op.tfrom && op.tfrom.length)) {
        const texts = v.note.pages[op.page].texts;
        const tout = back ? op.tto : op.tfrom.map(it => it.text);
        for (const b of tout) { const i = texts.indexOf(b); if (i >= 0) texts.splice(i, 1); }
        if (back) for (const it of op.tfrom) texts.splice(Math.min(it.index, texts.length), 0, it.text);
        else texts.push(...op.tto);
        renderTexts(v, op.page);
      }
    } else if (op.type === 'texts') {
      // Typed text added, changed (the old block out, the new one in its
      // place) or removed.
      const texts = v.note.pages[op.page].texts;
      const out = back ? op.to : op.from, inn = back ? op.from : op.to;
      let at = -1;
      for (const b of out) { const i = texts.indexOf(b); if (i >= 0) { if (at < 0) at = i; texts.splice(i, 1); } }
      texts.splice(at < 0 ? texts.length : at, 0, ...inn.filter(b => !texts.includes(b)));
      renderTexts(v, op.page);
    } else if (op.type === 'paper') {
      v.note.paper = back ? op.from : op.to;
      if (isCanvas(v)) { paintTools(v); scheduleComposite(v); } else renderAll(v);
    } else if (op.type === 'layout') {
      v.note.layout = back ? op.fromLayout : op.toLayout;
      v.note.pages = (back ? op.fromPages : op.toPages).map(clonePage);
      ensureTrail(v);
      layout(v);
      renderAll(v);
      if (isCanvas(v)) {
        if (!F.isBlankNote(v.note)) fitCanvas(v, { maxZoom: 1, user: false });
        else setCamera(v, 0, 0, 1, { user: false, settle: true });
      }
    } else if (op.type === 'title') {
      v.note.title = back ? op.from : op.to;
      showTitle(v);
    } else if (op.type === 'textMeta') {
      const p = v.note.pages[op.page];
      if (p) {
        p.text = back ? op.fromText : op.toText;
        p.semantics = back ? op.fromSem : op.toSem;
        if (v.semOpen) paintSemPanel(v);
        if (isCanvas(v)) paintHud(v);
      }
    }
  }
  const clonePage = p => ({ ...p, strokes: p.strokes.slice(), texts: p.texts.slice(), extra: p.extra.slice() });
  function undo(v) { const op = v.undo.pop(); if (!op) return; clearSel(v); apply(v, op, true); v.redo.push(op); changed(v, op.page); }
  function redo(v) { const op = v.redo.pop(); if (!op) return; clearSel(v); apply(v, op, false); v.undo.push(op); changed(v, op.page); }
  function setPaper(v, paper) {
    if (!v.note || v.note.paper === paper) return;
    const from = v.note.paper;
    v.note.paper = paper;
    commit(v, { type: 'paper', from, to: paper });
    setPref('paper', paper);
    if (isCanvas(v)) { paintTools(v); scheduleComposite(v); } else renderAll(v);
  }
  function setLayout(v, next) {
    if (next !== 'canvas' && next !== 'pages') return;
    setPref('layout', next);
    if (!v.note || v.ws.readOnly) return;
    const fromLayout = v.note.layout || F.DEFAULT_LAYOUT;
    if (fromLayout === next) return;
    commitEdit(v);
    clearSel(v);
    hidePasteBar(v);
    const fromPages = v.note.pages.map(clonePage);
    let nextPages;
    if (next === 'canvas') {
      const merged = F.blankPage();
      const texts = [];
      v.note.pages.forEach((p, i) => {
        const dy = i * (F.PAGE_H + F.PAGE_GAP);
        for (const s of p.strokes) {
          if (!dy) merged.strokes.push(s);
          else {
            const pts = s.pts.map((n, k) => k % 3 === 1 ? n + dy : n);
            const st = penStroke(s, { pts, w: s.w, t0: s.t0, dur: s.dur });
            merged.strokes.push(st);
          }
        }
        for (const b of p.texts) merged.texts.push(dy ? { ...b, y: b.y + dy } : b);
        if (p.extra.length) {
          if (!dy) merged.extra.push(...p.extra);
          else merged.extra.push({ tag: 'g', attrs: { transform: `translate(0 ${dy})` }, children: p.extra.slice() });
        }
        if (p.text) texts.push(p.text);
      });
      merged.text = texts.join('\n\n');
      nextPages = [merged];
    } else {
      const p0 = v.note.pages[0] || F.blankPage();
      const b = F.contentBounds(p0);
      const dx = b && b.x0 < 20 ? 40 - b.x0 : 0;
      const dy = b && b.y0 < 20 ? 40 - b.y0 : 0;
      nextPages = [F.blankPage()];
      const need = pi => { while (nextPages.length <= pi) nextPages.push(F.blankPage()); return nextPages[pi]; };
      for (const s of p0.strokes) {
        const sb = boxOf(s);
        const cy = (sb.y0 + sb.y1) / 2 + dy;
        const pi = Math.max(0, Math.floor(cy / F.PAGE_H));
        const offY = dy - pi * F.PAGE_H;
        const pts = (dx || offY) ? s.pts.map((n, k) => k % 3 === 0 ? n + dx : k % 3 === 1 ? n + offY : n) : s.pts;
        const st = (dx || offY) ? penStroke(s, {pts, w:s.w, t0:s.t0, dur:s.dur}) : s;
        need(pi).strokes.push(st);
      }
      for (const t of p0.texts) {
        const pi = Math.max(0, Math.floor((t.y + dy) / F.PAGE_H));
        const offY = dy - pi * F.PAGE_H;
        need(pi).texts.push((dx || offY) ? { ...t, x: t.x + dx, y: t.y + offY } : t);
      }
      if (p0.extra.length) nextPages[0].extra.push(...p0.extra);
      if (p0.text) nextPages[0].text = p0.text;
    }
    v.note.layout = next;
    v.note.pages = nextPages;
    commit(v, { type: 'layout', page: 'all', fromLayout, toLayout: next, fromPages, toPages: nextPages.map(clonePage) });
    ensureTrail(v);
    layout(v);
    renderAll(v);
    if (next === 'canvas') {
      if (!F.isBlankNote(v.note)) fitCanvas(v, { maxZoom: 1, user: true });
      else setCamera(v, 0, 0, 1, { user: true, settle: true });
    }
  }
  function addPage(v) {
    if (isCanvas(v)) return;
    // A page after the last written one: the blank one already waiting, shown.
    ensureTrail(v);
    const last = v.pages[v.note.pages.length - 1];
    last?.el.scrollIntoView({ block: 'start', behavior: einkNow() ? 'auto' : 'smooth' });
  }

  // ---- saving ----
  function changed(v, page) {
    if (v.tidy && !v.tidy._updating) closeTidyBar(v, true);
    v.rev++;
    // Ship the line before toolbar, history and sidebar work. A new line
    // changes the undo buttons, not all the pen samples in the palette.
    v.live?.local(v.note, page);
    $('inkUndo').disabled = v.ws.readOnly || !v.undo.length;
    $('inkRedo').disabled = v.ws.readOnly || !v.redo.length;
    paintEmpty(v);
    if (isCanvas(v)) paintHud(v);
    if (v.semOpen) paintSemPanel(v);
    if (typeof OpenFiles !== 'undefined') OpenFiles.edited(v.ws.path, v.ws.project || '');
    if (v.live) return;
    setStatus(v, 'Unsaved');
    clearTimeout(v.timer);
    v.timer = setTimeout(() => save(v), SAVE_AFTER_MS);
  }
  async function save(v) {
    if (v.live) return v.live.flush();
    clearTimeout(v.timer);
    if (!v.note || v.rev === v.savedRev) return;
    // Never while a line is being drawn: the pen gets every millisecond.
    if (v.draw && !v.disposed) { v.timer = setTimeout(() => save(v), 600); return; }
    if (v.saving) { v.again = true; return; }
    v.saving = true;
    setStatus(v, 'Saving…');
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        const rev = v.rev;
        const text = F.serialize(v.note);
        let out;
        try { out = await postJson('/api/file/save', { path: v.ws.path, baseSha: v.baseSha, text, actor: 'human', input: 'pen', project: v.ws.project || '' }); }
        catch { out = { error: 'offline' }; }
        if (out && !out.error) {
          v.baseSha = out.sha; v.base = F.parse(text); v.savedRev = rev;
          dropDraft(v);
          setStatus(v, v.rev === rev ? 'Saved' : 'Unsaved');
          break;
        }
        if (out && /changed on disk/.test(out.error)) { if (!(await mergeFromDisk(v))) break; continue; }
        // Not reachable, or refused: the note stays here and on this device.
        keepDraft(v, text);
        setStatus(v, out.error === 'offline' ? 'Not saved: no connection. Kept on this device; retrying' : '⚠ Not saved: ' + out.error);
        clearTimeout(v.timer);
        v.timer = setTimeout(() => save(v), out.error === 'offline' ? 5000 : 15000);
        break;
      }
    } finally {
      v.saving = false;
    }
    if (v.again) { v.again = false; if (v.rev !== v.savedRev) save(v); }
  }
  // Another device (or an agent) saved this note: merge, don't overwrite.
  async function mergeFromDisk(v) {
    let d;
    try { d = await (await fetch('/api/file/read?' + new URLSearchParams({ path: v.ws.path }))).json(); } catch { return false; }
    if (d.error || v.disposed && !v.note) return false;
    let theirs;
    try { theirs = F.parse(d.text); } catch { setStatus(v, '⚠ The file on disk is no longer a note; not saved over it'); return false; }
    v.note = F.merge(v.base, v.note, theirs);
    v.base = theirs; v.baseSha = d.sha;
    ensureTrail(v);
    if (!v.disposed) { renderAll(v); showTitle(v); toastOnce(v, 'This note changed on another device. Both versions are merged.'); }
    return true;
  }
  // Coming back to a note left open while another device wrote in it.
  async function refreshFromDisk(v) {
    if (v.disposed || v.saving || v.draw) return;
    let d;
    try { d = await (await fetch('/api/file/read?' + new URLSearchParams({ path: v.ws.path }))).json(); } catch { return; }
    if (v.disposed || d.error || d.sha === v.baseSha || v.saving || v.draw) return;
    let theirs; try { theirs = F.parse(d.text); } catch { return; }
    const clean = v.rev === v.savedRev;
    v.note = clean ? theirs : F.merge(v.base, v.note, theirs);
    v.base = F.parse(d.text); v.baseSha = d.sha;
    if (clean) { v.undo = []; v.redo = []; }
    ensureTrail(v);
    renderAll(v); showTitle(v);
    setStatus(v, clean ? 'Updated from another device' : 'Unsaved');
    if (!clean) save(v);
  }
  function toastOnce(v, text) { if (v.toasted === text) return; v.toasted = text; if (typeof toast === 'function') toast(text); }
  function keepDraft(v, text) { try { localStorage.setItem(draftKey(v.ws.path), JSON.stringify({ sha: v.baseSha, text, at: Date.now() })); } catch {} }
  function dropDraft(v) { try { localStorage.removeItem(draftKey(v.ws.path)); } catch {} }
  // Writing that never reached the computer comes back the next time the
  // note opens on this device, merged with what is on disk now.
  function restoreDraft(v, disk) {
    let draft;
    try { draft = JSON.parse(localStorage.getItem(draftKey(v.ws.path)) || 'null'); } catch { draft = null; }
    if (!draft || !draft.text || draft.text === disk.text) { if (draft) dropDraft(v); return; }
    let mine; try { mine = F.parse(draft.text); } catch { dropDraft(v); return; }
    v.note = draft.sha === disk.sha ? mine : F.merge(null, mine, F.parse(disk.text));
    v.rev++; v.oldDraft = true;
    setTimeout(() => { if (!v.disposed) save(v); }, 300);
    toastOnce(v, 'Writing from this device that had not been saved is back in the note.');
  }

  function wireLifecycle(v) {
    const hide = () => {
      if (document.visibilityState === 'hidden') {
        finishPending(v); flush(v);
        clearWet(v); onPeerCursorOff(v);
      } else if (v.live) v.live.wake();
      else refreshFromDisk(v);
    };
    const unload = () => { finishPending(v); flush(v, true); };
    const online = () => { if (v.live) v.live.wake(); else if (v.rev !== v.savedRev) save(v); };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', unload);
    window.addEventListener('online', online);
    v.cleanups.push(() => { document.removeEventListener('visibilitychange', hide); window.removeEventListener('pagehide', unload); window.removeEventListener('online', online); });
  }
  // Leaving: the last strokes are kept on this device first (that never
  // fails), then sent; a page that is closing sends what fits in a beacon.
  function flush(v, closing = false) {
    if (v.live) return v.live.flush(closing);
    if (!v.note || v.rev === v.savedRev) return;
    const text = F.serialize(v.note);
    keepDraft(v, text);
    if (closing) {
      const body = JSON.stringify({ path: v.ws.path, baseSha: v.baseSha, text, actor: 'human', input: 'pen', project: v.ws.project || '' });
      if (body.length < 60000) { try { fetch('/api/file/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }); } catch {} }
      return;
    }
    save(v);
  }
  function rememberPlace(v) {
    clearTimeout(v.placeTimer);
    v.placeTimer = setTimeout(() => {
      if (v.disposed) return;
      if (isCanvas(v)) {
        setPref('place:' + v.ws.path, JSON.stringify({ x: +v.cam.x.toFixed(1), y: +v.cam.y.toFixed(1), z: +v.cam.zoom.toFixed(4) }));
        return;
      }
      const sc = v.scroll, max = sc.scrollHeight;
      setPref('place:' + v.ws.path, max > 0 ? (sc.scrollTop / max).toFixed(4) : '0');
    }, 400);
  }

  function disposeView(v) {
    if (v.disposed) return;
    finishPending(v);
    commitEdit(v);
    flushLog(v);
    flush(v, !!v.live);
    if (v.cursorSentKey) { v.cursorSentKey = ''; try { v.live?.sendCursor(null); } catch {} }
    v.live?.close();
    if (v.bridgePreview) { try { window.ChatteringInk.setInkPreview(0); } catch {} }
    if (v.bridgeCursor) { try { window.ChatteringInk.setCursorActive(false); } catch {} }
    v.disposed = true;
    stopCanvasMotion(v);
    if (v.compRaf) { cancelAnimationFrame(v.compRaf); v.compRaf = 0; }
    v.lab?.();
    if (v.remoteRaf) { cancelAnimationFrame(v.remoteRaf); v.remoteRaf = 0; }
    clearTimeout(v.tileTimer); clearTimeout(v.wheelTimer); clearTimeout(v.placeTimer); clearTimeout(v.cursorOffTimer);
    for (const cur of v.remoteCursors.values()) clearTimeout(cur.timer);
    v.remoteCursors.clear();
    v.localCursor = null;
    if (v.localCursorEl) v.localCursorEl.hidden = true;
    for (const layer of v.pageCursorLayers.values()) layer.canvas.remove();
    v.pageCursorLayers.clear();
    clearWet(v);
    native(v, false);
    v.observer?.disconnect();
    if (v.eraseRaf) cancelAnimationFrame(v.eraseRaf);
    for (const fn of v.cleanups) { try { fn(); } catch {} }
    v.cleanups = [];
    if (view === v) view = null;
  }

  // ---- the page as a picture (download now; reading and AI later) ----
  async function pageImage(v, i, { scale = 2, background = '#ffffff' } = {}) {
    // The paper and anything added, as the file shows them; the pen's lines
    // then as the page draws them (each pen's shape, grain and highlight),
    // so a picture shows what the person saw, not plain centre lines.
    if (isCanvas(v)) {
      const page = v.note.pages[0] || F.blankPage();
      const b = F.contentBounds(page);
      const pad = F.CANVAS_PAD || 80;
      const vx = b ? Math.floor(b.x0 - pad) : 0;
      const vy = b ? Math.floor(b.y0 - pad) : 0;
      const vw = b ? Math.max(400, Math.ceil(b.x1 - b.x0 + pad * 2)) : 1000;
      const vh = b ? Math.max(400, Math.ceil(b.y1 - b.y0 + pad * 2)) : 750;
      const s = Math.min(scale, 4096 / Math.max(vw, vh));
      const one = { ...v.note, pages: [{ ...page, strokes: [] }] };
      const svg = F.serialize(one, { bounds: b || { x0: vx + pad, y0: vy + pad, x1: vx + vw - pad, y1: vy + vh - pad } });
      const img = new Image();
      const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
      try {
        await new Promise((ok, no) => { img.onload = ok; img.onerror = () => no(new Error('could not draw the canvas')); img.src = url; });
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(vw * s)); c.height = Math.max(1, Math.round(vh * s));
        const ctx = c.getContext('2d');
        ctx.fillStyle = background; ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(img, 0, 0, c.width, c.height);
        ctx.setTransform(s, 0, 0, s, -vx * s, -vy * s);
        const look = { ink: '#1d1f21', light: true, highlight: HIGHLIGHT };
        for (const st of page.strokes) if (st.pts.length >= 3) fillStroke(v, ctx, st, look);
        return await new Promise(ok => c.toBlob(ok, 'image/png'));
      } finally { URL.revokeObjectURL(url); }
    }
    const page = v.note.pages[i];
    const one = { ...v.note, pages: [{ ...page, strokes: [] }] };
    const svg = F.serialize(one);
    const img = new Image();
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    try {
      await new Promise((ok, no) => { img.onload = ok; img.onerror = () => no(new Error('could not draw the page')); img.src = url; });
      const c = document.createElement('canvas');
      c.width = Math.round(F.PAGE_W * scale); c.height = Math.round(F.PAGE_H * scale);
      const ctx = c.getContext('2d');
      ctx.fillStyle = background; ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      const look = { ink: '#1d1f21', light: true, highlight: HIGHLIGHT };
      for (const s of page.strokes) if (s.pts.length >= 3) fillStroke(v, ctx, s, look);
      return await new Promise(ok => c.toBlob(ok, 'image/png'));
    } finally { URL.revokeObjectURL(url); }
  }
  function visiblePage(v) {
    if (isCanvas(v)) return 0;
    const mid = v.scroll.getBoundingClientRect();
    return pageAt(v, mid.top + mid.height / 2);
  }
  // Optional portable appearance; the synchronized note keeps just its
  // editable centre lines and physical input, not a second set of marks.
  async function artSvg(v, i, vector = false) {
    const note = { ...v.note, pages: [clonePage(v.note.pages[i])] };
    const textures = new Map(), vectors = new Map(), canvas = document.createElement('canvas');
    let bytes = 0, frame = performance.now();
    for (const s of note.pages[0].strokes) {
      if (vector || F.penOf(s).fill !== 'grain') {
        if (!media) throw new Error('Reload Chattering after the server update to export detailed vectors.');
        const svg=media.svg(s);
        if ((bytes += svg.length) > 24*1024*1024) throw new Error('Detailed ink exceeds 24 MB. Use a PNG or the original editable note.');
        vectors.set(s,svg);
        if (performance.now()-frame>14) { await new Promise(requestAnimationFrame); frame=performance.now(); }
        continue;
      }
      const b = F.bounds(s), pad = Math.ceil(F.strokePad(s)) + 2;
      const x = Math.floor(b.x0)-pad, y = Math.floor(b.y0)-pad;
      const width = Math.ceil(b.x1)+pad-x, height = Math.ceil(b.y1)+pad-y;
      const scale = Math.min(2, 2048 / Math.max(width,height));
      canvas.width = Math.ceil(width*scale); canvas.height = Math.ceil(height*scale);
      const c = canvas.getContext('2d');
      c.setTransform(scale,0,0,scale,-x*scale,-y*scale);
      fillStroke(v,c,s,{ink:'#1d1f21',light:true,highlight:HIGHLIGHT});
      const href = canvas.toDataURL('image/png');
      if (!href.startsWith('data:image/png;') || (bytes+=href.length)>24*1024*1024) throw new Error('Too much texture for one art SVG. Use a PNG or the original editable note.');
      textures.set(s,{x,y,width:canvas.width/scale,height:canvas.height/scale,href});
      if (performance.now()-frame>14) { await new Promise(requestAnimationFrame); frame=performance.now(); }
    }
    canvas.width=canvas.height=0;
    const blob = new Blob([F.serialize(note,{textures,vectors})], {type:'image/svg+xml'});
    if (blob.size>24*1024*1024) throw new Error('Art SVG exceeds 24 MB. Use a PNG or the original editable note.');
    return blob;
  }
  async function downloadPage(v, art = false) {
    const i = visiblePage(v);
    try {
      const blob = art ? await artSvg(v,i,art==='vector') : await pageImage(v, i);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = v.ws.path.split(/[\\/]/).pop().replace(/\.ink\.svg$/i, '') + (isCanvas(v) ? '-canvas' : '-page-' + (i + 1)) + (art==='vector' ? '-vector.ink.svg' : art ? '-art.ink.svg' : '.png');
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    } catch (err) { errToast(err.message); }
  }

  // ---- the lasso (design/99) ----
  // Circle lines with the pen (or the mouse) to select them. A selection
  // floats in its own layer over the page, framed, with its buttons: Ask
  // (the circled lines as a picture, to the conversation beside the note or
  // a new one in its project), Delete, Done. Drag it with the pen or a
  // finger to move it. Selected lines are lines of at least half their
  // points inside the loop.
  const SEL_PAD = 8; // page units around a selection's lines
  function lassoDown(v, ev) {
    const touch = ev.pointerType === 'touch';
    if (ev.pointerType === 'mouse' && ev.button !== 0) return false;
    // In the selection: drag it (a finger too, unless it is a palm).
    if (v.sel && inSel(v, ev) && !(touch && Math.max(ev.width || 0, ev.height || 0) > PALM_SIZE)) {
      ev.preventDefault();
      const rect = surfaceRect(v, v.sel.page);
      const cam = isCanvas(v) ? { x: v.cam.x, y: v.cam.y, zoom: v.cam.zoom } : null;
      v.drag = { id: ev.pointerId, rect, cam, at: toWorld(v, rect, ev.clientX, ev.clientY, cam), dx: 0, dy: 0 };
      v.sel.bar.hidden = true;
      try { v.scroll.setPointerCapture(ev.pointerId); } catch {}
      return true;
    }
    if (touch) return false; // a finger outside it scrolls/pans, as everywhere
    ev.preventDefault();
    if (ev.pointerType === 'pen') { v.lastPen = performance.now(); notePen(); }
    const i = pageAt(v, ev.clientY);
    const rect = surfaceRect(v, i), stage = v.scroll.getBoundingClientRect();
    const cam = isCanvas(v) ? { x: v.cam.x, y: v.cam.y, zoom: v.cam.zoom } : null;
    v.lasso = { id: ev.pointerId, page: i, rect, stage, cam, pts: [], last: null };
    try { v.scroll.setPointerCapture(ev.pointerId); } catch {}
    lassoMove(v, ev);
    return true;
  }
  function lassoMove(v, ev) {
    const L = v.lasso, c = v.ctx;
    if (ev.cancelable) ev.preventDefault();
    const list = typeof ev.getCoalescedEvents === 'function' && ev.getCoalescedEvents().length ? ev.getCoalescedEvents() : [ev];
    for (const e2 of list) {
      const [wx, wy] = toWorld(v, L.rect, e2.clientX, e2.clientY, L.cam || v.cam);
      L.pts.push(wx, wy);
      const x = e2.clientX - L.stage.left, y = e2.clientY - L.stage.top;
      if (L.last && c) {
        // Dots, not a line: what is being drawn is a selection, not ink.
        c.save(); c.setLineDash([0, 7]); c.lineCap = 'round'; c.lineWidth = einkNow() ? 3.2 : 2.6; c.strokeStyle = inkColor(v); c.lineDashOffset = -(L.dist || 0);
        c.beginPath(); c.moveTo(L.last[0], L.last[1]); c.lineTo(x, y); c.stroke(); c.restore();
        L.dist = (L.dist || 0) + Math.hypot(x - L.last[0], y - L.last[1]); // dots keep their spacing across moves
        v.liveDirty = true;
      }
      L.last = [x, y];
    }
    if (L.pts.length >= 2) emitCursor(v, L.page, L.pts[L.pts.length - 2], L.pts[L.pts.length - 1], 'down', 'lasso', { local: false });
  }
  function lassoUp(v, ev, cancelled) {
    const L = v.lasso;
    v.lasso = null;
    settleLive(v, true);
    if (!cancelled && L.pts.length >= 2 && (ev.pointerType === 'pen' || ev.pointerType === 'mouse')) {
      emitCursor(v, L.page, L.pts[L.pts.length - 2], L.pts[L.pts.length - 1], 'hover', 'lasso', { local: ev.pointerType === 'pen', force: true });
    } else clearLocalCursor(v);
    if (cancelled) return;
    lassoFinish(v, L.page, L.pts);
  }
  // A finished loop (page/world units), from the page's own lasso or the app's
  // fast one. A loop too small to hold anything is a tap: it lets go of a
  // selection, or offers to paste what was copied, there.
  function lassoFinish(v, page, poly) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let k = 0; k < poly.length; k += 2) { x0 = Math.min(x0, poly[k]); x1 = Math.max(x1, poly[k]); y0 = Math.min(y0, poly[k + 1]); y1 = Math.max(y1, poly[k + 1]); }
    if (poly.length < 6 || Math.max(x1 - x0, y1 - y0) * v.scale < 8) {
      if (v.sel || v.pasteBar) { clearSel(v); hidePasteBar(v); }
      else if (poly.length >= 2 && readClip()) showPasteBar(v, page, poly[0], poly[1]);
      return;
    }
    hidePasteBar(v);
    const list = isCanvas(v) ? gridQuery(v, x0 - 20, y0 - 20, x1 + 20, y1 + 20) : v.note.pages[page].strokes;
    const chosen = list.filter(st => {
      const p = st.pts, n = p.length / 3;
      let inside = 0;
      for (let k = 0; k < p.length; k += 3) if (inPoly(poly, p[k], p[k + 1])) inside++;
      return inside * 2 >= n && inside > 0;
    });
    // A typed text whose middle is inside the loop.
    const texts = v.note.pages[page].texts.filter(b => { const q = tbox(b); return inPoly(poly, (q.x0 + q.x1) / 2, (q.y0 + q.y1) / 2); });
    if (!chosen.length && !texts.length) { clearSel(v); toastSafe('Nothing inside the loop: circle the lines to select.'); return; }
    selectStrokes(v, page, chosen, texts);
  }

  // ---- copy and paste ----
  // What was copied is kept on this device (so it pastes into another note
  // too), as lines relative to their box's corner. Also offered to the
  // system clipboard as a picture where the browser allows it, to paste
  // into a message or another app.
  const CLIP = 'chattering.ink.clip';
  function readClip() {
    try {
      const c = JSON.parse(localStorage.getItem(CLIP) || 'null');
      if (!c || !Array.isArray(c.strokes)) return null;
      if (!Array.isArray(c.texts)) c.texts = [];
      return c.strokes.length || c.texts.length ? c : null;
    } catch { return null; }
  }
  function copySel(v) {
    const S = v.sel;
    if (!S) return;
    const ox = S.box.x0, oy = S.box.y0;
    const strokes = S.list.map(st => {
      const pts = st.pts.map((n, k) => k % 3 === 0 ? +(n - ox).toFixed(1) : k % 3 === 1 ? +(n - oy).toFixed(1) : +n.toFixed(2));
      return penStroke(st, { pts, w: st.w, dur: st.dur });
    });
    const texts = (S.tlist || []).map(b => ({ x: +(b.x - ox).toFixed(1), y: +(b.y - oy).toFixed(1), w: b.w, size: b.size, lh: b.lh, text: b.text, lines: b.lines }));
    try { localStorage.setItem(CLIP, JSON.stringify({ strokes, texts, w: S.box.x1 - ox, h: S.box.y1 - oy })); }
    catch { return toastSafe('Too much to copy at once.'); }
    try {
      if (navigator.clipboard && window.ClipboardItem) {
        const img = selImage(v);
        fetch(img.preview).then(r => r.blob()).then(blob => navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])).catch(() => {});
      }
    } catch {}
    const n = S.list.length + texts.length;
    toastSafe(`Copied ${countWords(S.list.length, texts.length)}. In Select, tap where ${n === 1 ? 'it' : 'they'} should go.`);
  }
  // Paste with the copied box's corner at (x, y) on a page (kept on the page)
  // or anywhere on an infinite canvas; the pasted lines become the selection.
  function paste(v, page, x, y) {
    const c = readClip();
    if (!c) return toastSafe('Nothing copied yet: select lines, then Copy.');
    hidePasteBar(v);
    clearSel(v);
    if (!isCanvas(v)) { x = Math.max(0, Math.min(F.PAGE_W - c.w, x)); y = Math.max(0, Math.min(F.PAGE_H - c.h, y)); }
    const now = Date.now();
    const to = c.strokes.map((st, k) => {
      const pts = st.pts.map((n, j) => j % 3 === 0 ? n + x : j % 3 === 1 ? n + y : n);
      const out = penStroke(st, { pts, w: st.w, t0: now + k, dur: st.dur || 0 });
      return out;
    });
    const tto = c.texts.map(b => ({ ...b, id: newTextId(), x: b.x + x, y: b.y + y, t0: now }));
    const op = { type: 'move', page, from: [], to, tfrom: [], tto };
    apply(v, op, false);
    commit(v, op);
    trailAfter(v, page);
    selectStrokes(v, page, to, tto);
  }
  function placePasteBar(v) {
    if (!v.pasteBar || !v.pasteWorld) return;
    const [x, y] = v.pasteWorld;
    if (isCanvas(v)) {
      const px = (x - v.cam.x) * v.cam.zoom, py = (y - v.cam.y) * v.cam.zoom;
      const bw = v.boardW || v.scroll.clientWidth || 800, bh = v.boardH || v.scroll.clientHeight || 600;
      v.pasteBar.style.cssText = `left:${clamp(px - 10, 4, Math.max(4, bw - 210))}px;top:${clamp(py - 52, 4, Math.max(4, bh - 52))}px`;
    } else {
      const k = v.pageW / F.PAGE_W;
      v.pasteBar.style.cssText = `left:${Math.max(4, Math.min(x * k - 10, v.pageW - 210))}px;top:${Math.max(4, y * k - 52)}px`;
    }
  }
  function showPasteBar(v, page, x, y) {
    hidePasteBar(v);
    const pg = v.pages[page];
    if (!pg) return;
    const bar = document.createElement('div');
    bar.className = 'ink-sel-bar ink-paste-bar';
    bar.innerHTML = '<button type="button" data-sel="paste">Paste here</button><button type="button" data-sel="cancel">Cancel</button>';
    bar.querySelector('[data-sel=paste]').onclick = () => paste(v, page, x, y);
    bar.querySelector('[data-sel=cancel]').onclick = () => hidePasteBar(v);
    pg.el.appendChild(bar);
    v.pasteBar = bar;
    v.pasteWorld = [x, y];
    placePasteBar(v);
    invalidateStageCache(v);
    holesSoon(v);
  }
  function hidePasteBar(v) {
    if (!v.pasteBar) return;
    v.pasteBar.remove(); v.pasteBar = null; v.pasteWorld = null;
    invalidateStageCache(v);
    holesSoon(v);
  }
  function inPoly(poly, x, y) {
    let inside = false;
    for (let i = 0, j = poly.length - 2; i < poly.length; j = i, i += 2) {
      const xi = poly[i], yi = poly[i + 1], xj = poly[j], yj = poly[j + 1];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function toastSafe(text) { try { if (typeof toast === 'function') toast(text); } catch {} }
  function selectStrokes(v, page, strokes, texts = []) {
    clearSel(v);
    const set = new Set(strokes);
    v.sel = { page, set, list: strokes, texts: new Set(texts), tlist: texts, box: selBox(strokes, texts), el: null, bar: null };
    if (strokes.length) repaint(v, page, v.sel.box); // the page without them: they show in the selection's layer
    renderTexts(v, page);
    showSel(v);
  }
  function selBox(strokes, texts) {
    const b = unionBox(strokes);
    for (const t of texts) { const q = tbox(t); b.x0 = Math.min(b.x0, q.x0); b.y0 = Math.min(b.y0, q.y0); b.x1 = Math.max(b.x1, q.x1); b.y1 = Math.max(b.y1, q.y1); }
    return b;
  }
  const countWords = (lines, texts) => [lines ? (lines === 1 ? 'one line' : lines + ' lines') : '', texts ? (texts === 1 ? 'one text' : texts + ' texts') : ''].filter(Boolean).join(' and ') || 'nothing';
  // The selection's layer: its lines drawn as they look, a dashed frame, and
  // its buttons above (below when the selection is at the top of the page).
  function showSel(v) {
    const S = v.sel;
    if (!S) return;
    S.el?.remove(); S.bar?.remove();
    const pg = v.pages[S.page];
    if (!pg) return;
    const canvasMode = isCanvas(v);
    const k = canvasMode ? v.cam.zoom : v.pageW / F.PAGE_W, dpr = dprOf();
    const x0 = S.box.x0 - SEL_PAD, y0 = S.box.y0 - SEL_PAD, w = S.box.x1 - S.box.x0 + 2 * SEL_PAD, h = S.box.y1 - S.box.y0 + 2 * SEL_PAD;
    const sx = canvasMode ? (x0 - v.cam.x) * k : x0 * k;
    const sy = canvasMode ? (y0 - v.cam.y) * k : y0 * k;
    const sw = w * k, sh = h * k;
    const el = document.createElement('div');
    el.className = 'ink-sel';
    el.style.cssText = `left:${sx}px;top:${sy}px;width:${sw}px;height:${sh}px`;
    const c = document.createElement('canvas');
    const cap = Math.min(1, 4096 / Math.max(sw * dpr, sh * dpr, 1));
    const eff = k * dpr * cap;
    c.width = Math.max(1, Math.round(sw * dpr * cap)); c.height = Math.max(1, Math.round(sh * dpr * cap));
    const ctx = c.getContext('2d');
    ctx.setTransform(eff, 0, 0, eff, -x0 * eff, -y0 * eff);
    for (const t of S.tlist || []) drawText(ctx, t, inkColor(v));
    for (const st of S.list) fillStroke(v, ctx, st);
    el.appendChild(c);
    const bar = document.createElement('div');
    bar.className = 'ink-sel-bar';
    bar.innerHTML = `<button type="button" data-sel="ask" title="Send these lines, as a picture, to a conversation">✦ Ask</button><button type="button" data-sel="copy">Copy</button><button type="button" data-sel="done">Done</button><button type="button" class="ink-sel-danger" data-sel="delete">Delete</button>`;
    if (S.list.length && !S.tlist.length) {
      const readBtn = document.createElement('button');
      readBtn.type = 'button'; readBtn.textContent = 'Read'; readBtn.dataset.sel = 'read';
      readBtn.title = 'Recognize selected handwriting into text';
      bar.querySelector('[data-sel=copy]').before(readBtn);
      readBtn.onclick = () => readInkAction(v, { mode: 'selection', page: S.page, strokes: S.list.slice(), box: { ...S.box } });
    }
    if (S.list.length && !S.tlist.length && !v.ws.readOnly) {
      const tidyBtn = document.createElement('button');
      tidyBtn.type = 'button'; tidyBtn.textContent = 'Tidy'; tidyBtn.dataset.sel = 'tidy';
      tidyBtn.title = 'Straighten baselines, smooth slant & polish selected handwriting';
      bar.querySelector('[data-sel=copy]').before(tidyBtn);
      tidyBtn.onclick = () => tidyStrokesAction(v, { scope: 'selection' });
      const adjust = document.createElement('button');
      adjust.type = 'button'; adjust.textContent = 'Adjust'; adjust.dataset.sel = 'adjust';
      bar.querySelector('[data-sel=done]').before(adjust);
      adjust.onclick = () => { S.adjust = true; showSel(v); };
      if (S.list.length===1 && window.InkLab) {
        const lab=document.createElement('button'); lab.type='button';lab.textContent='Pen lab';lab.dataset.sel='lab';
        lab.onclick=()=>openPenLab(v,S.list[0]);adjust.after(lab);
      }
      if (S.adjust) {
        bar.innerHTML = `<button type="button" data-sel="smaller" aria-label="Shrink 10 percent">−</button>
          <button type="button" data-sel="larger" aria-label="Enlarge 10 percent">+</button>
          <button type="button" data-sel="left" aria-label="Rotate left five degrees">↶ 5°</button>
          <button type="button" data-sel="right" aria-label="Rotate right five degrees">↷ 5°</button>
          <button type="button" data-sel="restyle" title="Apply current pen, size and colour">Use pen</button>
          <button type="button" data-sel="done">Done</button>`;
        for (const b of bar.querySelectorAll('button')) b.onclick = () => {
          if (b.dataset.sel === 'done') clearSel(v); else adjustSelection(v,b.dataset.sel);
        };
      }
    }
    const maxW = canvasMode ? (v.boardW || v.scroll.clientWidth || 800) : v.pageW;
    const maxH = canvasMode ? (v.boardH || v.scroll.clientHeight || 600) : Infinity;
    const above = sy > 56;
    const barTop = canvasMode ? clamp(above ? sy - 50 : sy + sh + 8, 4, Math.max(4, maxH - 56)) : (above ? sy - 50 : sy + sh + 8);
    bar.style.cssText = `left:${Math.max(4, Math.min(sx, Math.max(4, maxW - 408)))}px;top:${barTop}px;max-width:${Math.max(120,maxW-8)}px`;
    if (!S.adjust) {
      bar.querySelector('[data-sel=copy]').onclick = () => copySel(v);
      bar.querySelector('[data-sel=ask]').onclick = () => askSel(v);
      bar.querySelector('[data-sel=delete]').onclick = () => deleteSel(v);
      bar.querySelector('[data-sel=done]').onclick = () => clearSel(v);
    }
    pg.el.append(el, bar);
    S.el = el; S.bar = bar;
    invalidateStageCache(v);
    holesSoon(v);
  }
  function inSel(v, ev) {
    const S = v.sel;
    if (!S || !S.el) return false;
    const r = S.el.getBoundingClientRect();
    return ev.clientX >= r.left - 6 && ev.clientX <= r.right + 6 && ev.clientY >= r.top - 6 && ev.clientY <= r.bottom + 6;
  }
  function clearSel(v) {
    const S = v.sel;
    if (!S) return;
    v.sel = null;
    S.el?.remove(); S.bar?.remove();
    if (S.list.length) repaint(v, S.page, S.box);
    if (S.tlist && S.tlist.length) renderTexts(v, S.page);
    invalidateStageCache(v);
    holesSoon(v);
  }
  function dragMove(v, ev) {
    const D = v.drag, S = v.sel;
    if (ev.cancelable) ev.preventDefault();
    if (!S) return;
    const [x, y] = toWorld(v, D.rect, ev.clientX, ev.clientY, D.cam || v.cam);
    if (isCanvas(v)) {
      D.dx = x - D.at[0];
      D.dy = y - D.at[1];
      const k = (D.cam || v.cam).zoom;
      S.el.style.transform = `translate(${D.dx * k}px,${D.dy * k}px)`;
      return;
    }
    // The lines stay on their page.
    D.dx = Math.max(-S.box.x0, Math.min(F.PAGE_W - S.box.x1, x - D.at[0]));
    D.dy = Math.max(-S.box.y0, Math.min(F.PAGE_H - S.box.y1, y - D.at[1]));
    const k = v.pageW / F.PAGE_W;
    S.el.style.transform = `translate(${D.dx * k}px,${D.dy * k}px)`;
  }
  function dragUp(v, ev, cancelled) {
    const D = v.drag, S = v.sel;
    v.drag = null;
    if (!S) return;
    if (cancelled || Math.hypot(D.dx, D.dy) < 0.5) { S.el.style.transform = ''; S.bar.hidden = false; return; }
    const list = v.note.pages[S.page].strokes;
    const from = S.list.map(stroke => ({ stroke, index: list.indexOf(stroke) })).filter(it => it.index >= 0).sort((a, b) => a.index - b.index);
    const to = S.list.map(st => {
      const pts = st.pts.slice();
      for (let k = 0; k < pts.length; k += 3) { pts[k] += D.dx; pts[k + 1] += D.dy; }
      const out = penStroke(st, { pts, w: st.w, t0: st.t0, dur: st.dur });
      return out;
    });
    const texts = v.note.pages[S.page].texts;
    const tfrom = (S.tlist || []).map(text => ({ text, index: texts.indexOf(text) })).filter(it => it.index >= 0).sort((a, b) => a.index - b.index);
    const tto = (S.tlist || []).map(b => ({ ...b, x: b.x + D.dx, y: b.y + D.dy }));
    replaceSelection(v,S,from,to,tfrom,tto);
  }
  function adjustSelection(v,action) {
    const S=v.sel;
    if (!S || v.ws.readOnly || S.tlist.length || !S.list.length) return;
    const list=v.note.pages[S.page].strokes;
    const from=list.flatMap((stroke,index)=>S.set.has(stroke)?[{stroke,index}]:[]);
    if (from.length!==S.list.length) return clearSel(v);
    const scale=action==='larger'?1.1:action==='smaller'?1/1.1:1;
    const angle=action==='left'?-5:action==='right'?5:0;
    const cs=scale*Math.cos(angle*Math.PI/180), sn=scale*Math.sin(angle*Math.PI/180);
    const cx=(S.box.x0+S.box.x1)/2, cy=(S.box.y0+S.box.y1)/2;
    const stamp=Date.now();
    const to=from.map(({stroke:s},i)=>{
      const pts=s.pts.slice();
      const transform=(p,j,ox,oy,round)=>{
        const x=p[j]-ox, y=p[j+1]-oy;
        p[j]=round(ox+cs*x-sn*y);p[j+1]=round(oy+sn*x+cs*y);
      };
      for(let j=0;j<pts.length;j+=3) transform(pts,j,cx,cy,x=>x);
      const out=penStroke(action==='restyle'?v:s,{pts,t0:stamp+i,dur:s.dur,w:action==='restyle'?v.width:s.w*scale});
      if (s.samples) {
        out.samples=s.samples.slice();
        for(let j=0;j<out.samples.length;j+=F.STRIDE) {
          transform(out.samples,j,0,0,Math.round);
          if(out.samples[j+5]>=0)out.samples[j+5]=(out.samples[j+5]+angle+360)%360;
        }
      }
      return out;
    });
    const box=selBox(to,[]);
    if (to.some(s=>s.w<.1 || s.w>200 || (s.samples && !F.validSamples(s.samples))) ||
        Math.max(...Object.values(box).map(Math.abs))>1e7) return toastSafe('This is outside the drawing limits.');
    if (!isCanvas(v) && (box.x0<0 || box.y0<0 || box.x1>F.PAGE_W || box.y1>F.PAGE_H)) return toastSafe('Move the selection farther inside the page first.');
    replaceSelection(v,S,from,to,[],[]);
  }
  function replaceSelection(v,S,from,to,tfrom,tto) {
    const page = S.page;
    S.el.remove(); S.bar.remove(); v.sel = null;
    const op = { type: 'move', page, from, to, tfrom, tto };
    apply(v, op, false);
    commit(v, op);
    selectStrokes(v, page, to, tto);
    if (S.adjust) { v.sel.adjust = true; showSel(v); }
  }
  function deleteSel(v) {
    const S = v.sel;
    if (!S) return;
    const list = v.note.pages[S.page].strokes, texts = v.note.pages[S.page].texts;
    const items = S.list.map(stroke => ({ stroke, index: list.indexOf(stroke) })).filter(it => it.index >= 0).sort((a, b) => b.index - a.index);
    const titems = (S.tlist || []).map(text => ({ text, index: texts.indexOf(text) })).filter(it => it.index >= 0).sort((a, b) => b.index - a.index);
    S.el?.remove(); S.bar?.remove(); v.sel = null;
    holesSoon(v);
    for (const it of items) list.splice(it.index, 1);
    for (const it of titems) texts.splice(it.index, 1);
    if (items.length) repaint(v, S.page, S.box);
    renderTexts(v, S.page);
    const op = { type: 'erase', page: S.page, items: items.concat(titems) };
    commit(v, op);
    offerUndo(v, op);
  }
  // Removing many lines at once says so, with a way back right where the
  // eye is (the toolbar's undo is far on a big tablet).
  function offerUndo(v, op) {
    if (typeof toast !== 'function') return;
    const what = countWords(op.items.filter(it => it.stroke).length, op.items.filter(it => it.text).length);
    try { toast(`Deleted ${what}. Tap here to undo.`, () => { if (!v.disposed && v.undo[v.undo.length - 1] === op) undo(v); }, '', { repeat: true }); } catch {}
  }
  // The selected lines as a picture: on white, as they look, a margin around.
  function selImage(v) {
    const S = v.sel;
    const x0 = S.box.x0 - 16, y0 = S.box.y0 - 16, w = S.box.x1 - S.box.x0 + 32, h = S.box.y1 - S.box.y0 + 32;
    const scale = Math.min(2, 1400 / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * scale)); c.height = Math.max(1, Math.round(h * scale));
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.setTransform(scale, 0, 0, scale, -x0 * scale, -y0 * scale);
    const look = { ink: '#1d1f21', light: true, highlight: HIGHLIGHT };
    for (const t of S.tlist || []) drawText(ctx, t, look.ink);
    for (const st of S.list) fillStroke(v, ctx, st, look);
    const url = c.toDataURL('image/png');
    return { mime: 'image/png', data: url.slice(url.indexOf(',') + 1), name: 'handwritten.png', preview: url };
  }
  // Where the note is, said the way a person and an agent find it: from its
  // project's folder when it has one.
  function noteLabel(v) {
    const p = v.ws.path, at = p.indexOf('/documents/');
    return at >= 0 ? p.slice(at + 1) : p.replace(/^.*\/notes\/chattering\//, '~/notes/chattering/');
  }
  // Ask: to the conversation beside the note, in its composer; else a new
  // conversation in the note's project. Nothing is sent: the person writes
  // (or says) the question and sends.
  async function askSel(v) {
    const S = v.sel;
    if (!S) return;
    const img = selImage(v);
    const loc = isCanvas(v) ? noteLabel(v) : `${noteLabel(v)}, page ${S.page + 1}`;
    // Send coordinates in the note's own frame, not pixels in the resized
    // screenshot. Pen ranges are hints: check against a current view before
    // replacing anything, since another device may have moved lines.
    const b = S.box, x = Math.floor(b.x0), y = Math.floor(b.y0);
    const box = [x, y, Math.max(1, Math.ceil(b.x1) - x), Math.max(1, Math.ceil(b.y1) - y)];
    const indices = [], picked = new Set(S.list);
    v.note.pages[S.page].strokes.forEach((s, i) => { if (picked.has(s)) indices.push(i + 1); });
    const spans = [];
    for (let i = 0; i < indices.length; i++) {
      const a = indices[i];
      while (indices[i+1] === indices[i]+1) i++;
      spans.push(a === indices[i] ? String(a) : `${a}-${indices[i]}`);
    }
    const hint = spans.length && spans.length <= 24 ? `, pen strokes ${spans.join(',')}` : '';
    const text = `About this part of my handwritten note (box [${box}]${hint}; ${loc}): `;
    const ws = v.ws;
    if (ws.placement === 'beside' && ws.besideKey && window.__chatteringV2 && window.__chatteringV2.mainComposer) {
      const comp = window.__chatteringV2.mainComposer;
      if ((comp.images || []).length >= 8) return toastSafe('Up to 8 images per message.');
      comp.addImageData(img);
      if (!comp.getDraftText().trim()) comp.setText(text);
      clearSel(v);
      if (typeof Pair !== 'undefined') Pair.focusConversation();
      comp.focus();
      return;
    }
    if (ws.placement === 'beside' && ws.besideKey && typeof renderAgentThumbs === 'function' && $('agentText')) {
      window._agentImages = window._agentImages || [];
      if (window._agentImages.length >= 8) return toastSafe('Up to 8 images per message.');
      window._agentImages.push(img);
      renderAgentThumbs();
      const ta = $('agentText');
      if (!ta.value.trim()) ta.value = text;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      clearSel(v);
      if (typeof Pair !== 'undefined') Pair.focusConversation();
      ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
      return;
    }
    if (typeof startDraftIn !== 'function') return toastSafe('Open a conversation beside the note (Page → A conversation beside) to ask there.');
    const at = ws.path.lastIndexOf('/documents/');
    clearSel(v);
    try { await save(v); } catch {}
    await startDraftIn(at >= 0 ? ws.path.slice(0, at) : '', { text, images: [img] });
    const ta = $('agentText');
    if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
  }

  // ---- Handwriting Tidy (Step 3a) & Semantic Reading (Step 2) ----
  function wireTidyAndSem(v) {
    const tbar = v.root.querySelector('.ink-tidy-bar');
    if (tbar) {
      tbar.querySelectorAll('button[data-tidy]').forEach(btn => {
        btn.onclick = () => {
          const act = btn.dataset.tidy;
          if (act === 'subtle' || act === 'balanced' || act === 'crisp') setTidyPreset(v, act);
          else if (act === 'compare') toggleTidyCompare(v);
          else if (act === 'undo') undoTidy(v);
          else if (act === 'keep') closeTidyBar(v, true);
        };
      });
    }
    const panel = v.root.querySelector('.ink-sem-panel');
    if (panel) {
      panel.querySelector('[data-sem="close"]').onclick = () => closeSemPanel(v);
      panel.querySelector('[data-sem="read"]').onclick = () => {
        if (v.semSel) {
          readInkAction(v, { mode: 'selection', page: v.semSel.page, strokes: v.semSel.strokes, box: v.semSel.box });
        } else {
          readInkAction(v, { mode: 'page' });
        }
      };
    }
  }
  function noteTokenBank(v) {
    if (!window.InkBeautify || !v.note) return [];
    if (v._tokenBankRev === v.rev && v._tokenBank) return v._tokenBank;
    v._tokenBank = window.InkBeautify.extractTokenBank(v.note.pages, 300);
    v._tokenBankRev = v.rev;
    return v._tokenBank;
  }
  function paintTidyBar(v) {
    const bar = v.root.querySelector('.ink-tidy-bar');
    if (!bar) return;
    const T = v.tidy;
    bar.hidden = !T;
    if (!T) { invalidateStageCache(v); holesSoon(v); return; }
    for (const p of ['subtle', 'balanced', 'crisp']) {
      const b = bar.querySelector(`[data-tidy="${p}"]`);
      if (b) b.setAttribute('aria-pressed', String(T.preset === p));
    }
    const cmp = bar.querySelector('[data-tidy="compare"]');
    if (cmp) cmp.setAttribute('aria-pressed', String(!!T.comparing));
    invalidateStageCache(v);
    holesSoon(v);
  }
  function applyTidySwapVisual(v, page, outList, inItems) {
    const list = v.note.pages[page].strokes;
    for (const st of outList) { const i = list.indexOf(st); if (i >= 0) list.splice(i, 1); }
    for (const it of inItems) {
      if (it && typeof it.index === 'number') list.splice(Math.min(it.index, list.length), 0, it.stroke);
      else list.push(it);
    }
    const all = outList.concat(inItems.map(it => it.stroke || it));
    if (all.length) repaint(v, page, unionBox(all));
  }
  function closeTidyBar(v, keep = true) {
    const T = v.tidy;
    if (!T) return;
    if (T.comparing) {
      // Restore the committed tidied strokes before closing compare mode.
      applyTidySwapVisual(v, T.page, T.origFrom.map(it => it.stroke), T.currentTo);
      T.comparing = false;
    }
    v.tidy = null;
    paintTidyBar(v);
    if (!keep) return;
  }
  function toggleTidyCompare(v) {
    const T = v.tidy;
    if (!T) return;
    if (v.sel) clearSel(v);
    if (!T.comparing) {
      applyTidySwapVisual(v, T.page, T.currentTo, T.origFrom);
      T.comparing = true;
    } else {
      applyTidySwapVisual(v, T.page, T.origFrom.map(it => it.stroke), T.currentTo);
      T.comparing = false;
    }
    paintTidyBar(v);
  }
  function undoTidy(v) {
    const T = v.tidy;
    if (!T) return;
    if (T.comparing) {
      applyTidySwapVisual(v, T.page, T.origFrom.map(it => it.stroke), T.currentTo);
      T.comparing = false;
    }
    const op = T.op;
    v.tidy = null;
    paintTidyBar(v);
    if (v.undo.length && v.undo[v.undo.length - 1] === op) {
      undo(v);
    } else {
      const list = v.note.pages[T.page].strokes;
      const fromNow = T.currentTo.map(stroke => ({ stroke, index: list.indexOf(stroke) })).filter(it => it.index >= 0).sort((a, b) => a.index - b.index);
      if (fromNow.length) {
        const revOp = { type: 'move', page: T.page, from: fromNow, to: T.origFrom.map(it => it.stroke), tfrom: [], tto: [] };
        apply(v, revOp, false);
        commit(v, revOp);
      }
    }
  }
  async function tidyStrokesAction(v, { scope = 'page', preset } = {}) {
    if (v.ws.readOnly || !v.note) return;
    if (!window.InkBeautify || !window.InkSemantics) await ensureInkEnhancers();
    if (!window.InkBeautify || !window.InkSemantics) return toastSafe('Handwriting tidy is loading — reload after server restart.');
    if (v.tidy) closeTidyBar(v, true);
    const chosen = preset || v.tidyPreset || 'balanced';
    const isSel = scope === 'selection' && v.sel && v.sel.list.length;
    const page = isSel ? v.sel.page : visiblePage(v);
    const pageObj = v.note.pages[page];
    if (!pageObj || !pageObj.strokes.length) return toastSafe('Nothing written on this page yet.');

    const targetStrokes = isSel ? v.sel.list.slice() : pageObj.strokes.slice();
    const res = window.InkBeautify.beautifyStrokes(targetStrokes, {
      preset: chosen,
      paper: v.note.paper,
      layout: v.note.layout,
      pageIndex: page,
      texts: pageObj.texts,
      treatAllAsWriting: !!isSel,
      tokenBank: noteTokenBank(v),
    });
    if (!res.changed.length) {
      return toastSafe(isSel ? 'Selected strokes are already neatly aligned.' : 'No handwriting lines found to tidy (drawings stay untouched).');
    }

    const list = pageObj.strokes;
    const from = res.changed
      .map(c => ({ stroke: c.from, index: list.indexOf(c.from) }))
      .filter(it => it.index >= 0)
      .sort((a, b) => a.index - b.index);
    const toMap = new Map(res.changed.map(c => [c.from, c.to]));
    const to = from.map(it => toMap.get(it.stroke));
    if (!from.length) return;

    if (v.sel) clearSel(v);
    const op = { type: 'move', page, from, to, tfrom: [], tto: [] };
    v.tidy = {
      page,
      scope: isSel ? 'selection' : 'page',
      preset: chosen,
      comparing: false,
      origFrom: from,
      origAll: targetStrokes,
      currentTo: to,
      op,
      stats: res.stats,
      _updating: true,
    };
    apply(v, op, false);
    commit(v, op);
    v.tidy._updating = false;
    v.tidyPreset = chosen;
    setPref('tidyPreset', chosen);
    paintTidyBar(v);
  }
  function setTidyPreset(v, preset) {
    const T = v.tidy;
    if (!T || !window.InkBeautify) return;
    if (T.comparing) toggleTidyCompare(v);
    if (T.preset === preset) return;
    const page = T.page;
    const pageObj = v.note.pages[page];
    const res = window.InkBeautify.beautifyStrokes(T.origAll, {
      preset,
      paper: v.note.paper,
      layout: v.note.layout,
      pageIndex: page,
      texts: pageObj.texts,
      treatAllAsWriting: T.scope === 'selection',
      tokenBank: noteTokenBank(v),
    });
    if (!res.changed.length) return;
    const origSet = new Set(T.origFrom.map(it => it.stroke));
    const toMap = new Map(res.changed.map(c => [c.from, c.to]));
    // Recompute from the exact original strokes without compounding warps.
    const nextTo = T.origFrom.map(it => toMap.get(it.stroke) || it.stroke);
    const list = pageObj.strokes;
    T._updating = true;
    if (v.undo.length && v.undo[v.undo.length - 1] === T.op) {
      // Revert current tidied strokes and replace the single tidy op cleanly.
      apply(v, T.op, true);
      v.undo.pop();
    } else {
      for (const st of T.currentTo) { const idx = list.indexOf(st); if (idx >= 0) list.splice(idx, 1); }
      for (const it of T.origFrom) if (!list.includes(it.stroke)) list.splice(Math.min(it.index, list.length), 0, it.stroke);
    }
    const freshFrom = T.origFrom.map(it => ({ stroke: it.stroke, index: Math.max(0, list.indexOf(it.stroke)) })).sort((a, b) => a.index - b.index);
    const orderedTo = freshFrom.map(it => toMap.get(it.stroke) || it.stroke);
    const nextOp = { type: 'move', page, from: freshFrom, to: orderedTo, tfrom: [], tto: [] };
    T.preset = preset;
    T.currentTo = orderedTo;
    T.op = nextOp;
    T.stats = res.stats;
    apply(v, nextOp, false);
    commit(v, nextOp);
    T._updating = false;
    v.tidyPreset = preset;
    setPref('tidyPreset', preset);
    paintTidyBar(v);
    void origSet;
  }

  function toggleSemPanel(v) {
    if (v.semOpen) closeSemPanel(v);
    else openSemPanel(v);
  }
  function openSemPanel(v) {
    v.semOpen = true;
    const panel = v.root.querySelector('.ink-sem-panel');
    if (panel) panel.hidden = false;
    paintSemPanel(v);
    invalidateStageCache(v);
    holesSoon(v);
  }
  function closeSemPanel(v) {
    v.semOpen = false;
    v.semSel = null;
    const panel = v.root.querySelector('.ink-sem-panel');
    if (panel) panel.hidden = true;
    invalidateStageCache(v);
    holesSoon(v);
  }
  function selectSemanticLine(v, page, strokeKeys) {
    const p = v.note?.pages[page];
    if (!p || !Array.isArray(strokeKeys) || !strokeKeys.length) return;
    const want = new Set(strokeKeys);
    const matched = p.strokes.filter(s => want.has(F.strokeKey(s, page)));
    if (!matched.length) return toastSafe('Those strokes changed since the last read.');
    if (isCanvas(v)) {
      const b = unionBox(matched);
      const cx = 0.5 * (b.x0 + b.x1), cy = 0.5 * (b.y0 + b.y1);
      const vx0 = v.cam.x, vy0 = v.cam.y, vx1 = vx0 + (v.boardW || 800) / v.cam.zoom, vy1 = vy0 + (v.boardH || 600) / v.cam.zoom;
      if (cx < vx0 || cx > vx1 || cy < vy0 || cy > vy1) {
        setCamera(v, cx - ((v.boardW || 800) * 0.45) / v.cam.zoom, cy - ((v.boardH || 600) * 0.45) / v.cam.zoom, v.cam.zoom, { user: true, settle: true });
      }
    }
    selectStrokes(v, page, matched);
  }
  function convertHandwritingToTyped(v, { page, strokes, box, text }) {
    if (v.ws.readOnly) return toastSafe('Read-only note.');
    const clean = String(text || '').trim();
    if (!clean) return toastSafe('No text to convert.');
    const p = v.note?.pages[page];
    if (!p) return;
    const list = p.strokes;
    const from = (strokes || []).map(stroke => ({ stroke, index: list.indexOf(stroke) })).filter(it => it.index >= 0).sort((a, b) => a.index - b.index);
    if (!from.length) return toastSafe('Handwriting strokes changed — read again first.');
    const b = box || unionBox(from.map(it => it.stroke));
    const lh = F.ruleOf(v.note.paper).step;
    const size = Math.max(16, Math.min(34, F.TEXT_SIZE));
    const maxW = isCanvas(v) ? Math.max(220, Math.min(820, (b.x1 - b.x0) + 120)) : Math.max(180, Math.min(F.PAGE_W - MARGIN - Math.max(MARGIN, b.x0), Math.max(360, (b.x1 - b.x0) + 80)));
    const x = isCanvas(v) ? b.x0 : clamp(b.x0, MARGIN, F.PAGE_W - MARGIN - 120);
    const y = isCanvas(v) ? b.y0 + lh * F.TEXT_ASCENT : clamp(b.y0 + lh * F.TEXT_ASCENT, F.baselineAt(v.note.paper, 0), F.PAGE_H - MARGIN);
    const block = makeBlock({ id: newTextId(), x, y, w: maxW, size, lh }, clean);
    if (v.sel) clearSel(v);
    const op = { type: 'move', page, from, to: [], tfrom: [], tto: [block] };
    apply(v, op, false);
    commit(v, op);
    v.semSel = null;
    if (v.semOpen) paintSemPanel(v);
    toastSafe('Converted to typed text. Undo restores the handwriting.');
  }
  function sendSemTextToChat(v, text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    const ws = v.ws;
    const msg = `From my handwritten note (${noteLabel(v)}):\n\n${clean}\n\n`;
    if (ws.placement === 'beside' && ws.besideKey && window.__chatteringV2 && window.__chatteringV2.mainComposer) {
      const comp = window.__chatteringV2.mainComposer;
      const cur = comp.getDraftText();
      comp.setText(cur ? cur + '\n\n' + msg : msg);
      if (typeof Pair !== 'undefined') Pair.focusConversation();
      comp.focus();
      return;
    }
    if (ws.placement === 'beside' && ws.besideKey && $('agentText')) {
      const ta = $('agentText');
      ta.value = ta.value ? ta.value + '\n\n' + msg : msg;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      if (typeof Pair !== 'undefined') Pair.focusConversation();
      ta.focus();
      return;
    }
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(clean).then(() => toastSafe('Copied text — paste into any conversation.'), () => toastSafe('Could not copy text.'));
    }
  }
  async function readInkAction(v, { mode = 'page', page, strokes, box } = {}) {
    if (v.semReading || !v.note) return;
    const pgIndex = Number.isInteger(page) ? page : visiblePage(v);
    const pgObj = v.note.pages[pgIndex];
    if (!pgObj) return;
    if (mode === 'page' && !pgObj.strokes.length && !pgObj.texts.length) {
      return toastSafe('Write something on this page first.');
    }
    v.semReading = true;
    v.semError = '';
    if (mode === 'selection') {
      v.semSel = { page: pgIndex, strokes: (strokes || []).slice(), box: box || null, text: '', semantics: null, pending: true };
    } else {
      v.semSel = null;
    }
    openSemPanel(v);
    try {
      // Flush pending strokes so the server sees the very latest writing.
      try { await save(v); } catch {}
      const payload = {
        path: v.ws.path,
        page: pgIndex,
        mode,
        save: mode === 'page' && !v.ws.readOnly,
        ...(mode === 'selection' && strokes?.length ? { strokeKeys: strokes.map(s => F.strokeKey(s, pgIndex)) } : {}),
      };
      const out = await postJson('/api/ink/read', payload);
      if (v.disposed) return;
      if (!out || out.error) throw new Error((out && out.error) || 'Could not read handwriting.');
      if (mode === 'selection') {
        v.semSel = {
          page: pgIndex,
          strokes: (strokes || []).slice(),
          box: box || null,
          text: out.text || '',
          semantics: out.semantics || null,
          engine: out.engine || '',
          model: out.model || '',
          pending: false,
        };
      } else {
        v.note.pages[pgIndex].text = out.text || '';
        v.note.pages[pgIndex].semantics = out.semantics || null;
        if (!v.live && out.sha) v.baseSha = out.sha;
        if (isCanvas(v)) paintHud(v);
      }
    } catch (err) {
      v.semError = err?.message || 'Could not read handwriting.';
      if (v.semSel) v.semSel.pending = false;
      toastSafe(v.semError);
    } finally {
      v.semReading = false;
      if (!v.disposed) paintSemPanel(v);
    }
  }
  function paintSemPanel(v) {
    const panel = v.root.querySelector('.ink-sem-panel');
    if (!panel || panel.hidden || !v.note) return;
    const titleEl = $('inkSemTitle');
    const badgeEl = $('inkSemBadge');
    const bodyEl = $('inkSemBody');
    const footEl = $('inkSemFoot');
    const readBtn = panel.querySelector('[data-sem="read"]');
    if (readBtn) {
      readBtn.disabled = !!v.semReading;
      readBtn.textContent = v.semReading ? 'Reading…' : (v.semSel ? 'Re-read' : (v.note.pages[visiblePage(v)]?.text ? 'Re-read' : 'Read'));
    }

    const isSel = !!v.semSel;
    const pageIndex = isSel ? v.semSel.page : visiblePage(v);
    const pg = v.note.pages[pageIndex];
    const sem = isSel ? v.semSel.semantics : (pg && pg.semantics);
    const plain = isSel ? (v.semSel.text || '') : String((pg && pg.text) || '');

    if (titleEl) titleEl.textContent = isSel ? 'Selected handwriting' : 'Handwriting text';
    if (badgeEl) {
      if (v.semReading) { badgeEl.textContent = 'Reading…'; badgeEl.dataset.state = 'busy'; }
      else if (v.semError) { badgeEl.textContent = 'Error'; badgeEl.dataset.state = 'stale'; }
      else if (isSel) { badgeEl.textContent = `${v.semSel.strokes.length} strokes`; badgeEl.dataset.state = 'fresh'; }
      else if (!plain && !sem) { badgeEl.textContent = 'Not read'; badgeEl.dataset.state = 'empty'; }
      else if (sem && window.InkSemantics && window.InkSemantics.isFresh(pg, pageIndex)) { badgeEl.textContent = 'Up to date'; badgeEl.dataset.state = 'fresh'; }
      else { badgeEl.textContent = 'New ink since read'; badgeEl.dataset.state = 'stale'; }
    }

    bodyEl.innerHTML = '';
    footEl.innerHTML = '';

    if (v.semReading) {
      bodyEl.innerHTML = '<p class="ink-sem-summary">Reading handwriting and linking lines to strokes…</p>';
      return;
    }
    if (v.semError) {
      bodyEl.innerHTML = `<p class="ink-sem-summary">${e(v.semError)}</p>`;
      return;
    }
    if (!plain && !sem) {
      const det = window.InkSemantics ? window.InkSemantics.analyzePage(pg, { pageIndex }) : null;
      const hint = det && det.lines.length
        ? `Detected ${det.lines.length} handwriting line${det.lines.length === 1 ? '' : 's'} (${det.lines.reduce((n, l) => n + l.words.length, 0)} word${det.lines.reduce((n, l) => n + l.words.length, 0) === 1 ? '' : 's'})${det.drawings.length ? ` and ${det.drawings.length} drawing region${det.drawings.length === 1 ? '' : 's'}` : ''}. Click Read to transcribe into searchable sentences.`
        : 'Click Read to transcribe this page into searchable text and sentences.';
      bodyEl.innerHTML = `<p class="ink-sem-summary">${e(hint)}</p>`;
      return;
    }

    if (sem && sem.summary) {
      const p = document.createElement('p');
      p.className = 'ink-sem-summary';
      p.textContent = sem.summary;
      bodyEl.appendChild(p);
    }
    if (sem && (sem.engine || sem.model)) {
      const meta = document.createElement('div');
      meta.className = 'ink-sem-meta';
      meta.textContent = `Recognized via ${sem.model || sem.engine}${sem.lines ? ` · ${sem.lines.length} line${sem.lines.length === 1 ? '' : 's'}` : ''}`;
      bodyEl.appendChild(meta);
    }

    if (sem && Array.isArray(sem.lines) && sem.lines.some(l => l.text)) {
      const wrap = document.createElement('div');
      wrap.className = 'ink-sem-lines';
      for (const ln of sem.lines) {
        if (!ln.text) continue;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ink-sem-line';
        btn.title = 'Click to highlight these strokes on the page';
        btn.innerHTML = `<span class="ink-sem-lid">${e(ln.id)}</span><span class="ink-sem-ltext">${e(ln.text)}</span>${ln.kind && ln.kind !== 'text' ? `<span class="ink-sem-lkind">${e(ln.kind)}</span>` : ''}`;
        btn.onclick = () => selectSemanticLine(v, pageIndex, ln.strokes);
        wrap.appendChild(btn);
      }
      bodyEl.appendChild(wrap);
    }

    if (sem && Array.isArray(sem.todos) && sem.todos.length) {
      const lbl = document.createElement('span');
      lbl.className = 'ink-pop-label';
      lbl.textContent = 'To-dos';
      const ul = document.createElement('ul');
      ul.className = 'ink-sem-todos';
      for (const t of sem.todos) {
        const li = document.createElement('li');
        li.textContent = t;
        ul.appendChild(li);
      }
      bodyEl.append(lbl, ul);
    }

    const editLbl = document.createElement('span');
    editLbl.className = 'ink-pop-label';
    editLbl.textContent = isSel ? 'Recognized text' : 'Stored note text (searchable)';
    const ta = document.createElement('textarea');
    ta.className = 'ink-sem-edit';
    ta.value = plain;
    ta.readOnly = v.ws.readOnly && !isSel;
    ta.setAttribute('aria-label', 'Recognized note text');
    bodyEl.append(editLbl, ta);

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.textContent = 'Copy text';
    copyBtn.onclick = () => {
      if (navigator.clipboard?.writeText) navigator.clipboard.writeText(ta.value).then(() => toastSafe('Copied text.'), () => toastSafe('Could not copy.'));
    };
    footEl.appendChild(copyBtn);

    const chatBtn = document.createElement('button');
    chatBtn.type = 'button';
    chatBtn.textContent = 'Send to chat';
    chatBtn.onclick = () => sendSemTextToChat(v, ta.value);
    footEl.appendChild(chatBtn);

    if (!v.ws.readOnly) {
      if (!isSel) {
        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.textContent = 'Save text';
        saveBtn.onclick = () => {
          const nextText = ta.value.trim();
          const prevText = pg.text || '';
          if (nextText === prevText) return toastSafe('Text is already saved.');
          const op = { type: 'textMeta', page: pageIndex, fromText: prevText, toText: nextText, fromSem: pg.semantics, toSem: pg.semantics };
          apply(v, op, false);
          commit(v, op);
          if (v.live && !v.semanticsEnabled) save(v);
          toastSafe('Saved note text.');
        };
        footEl.appendChild(saveBtn);
      }
      const typedBtn = document.createElement('button');
      typedBtn.type = 'button';
      typedBtn.textContent = 'To typed text';
      typedBtn.title = 'Replace handwriting strokes with editable typed text (undoable)';
      typedBtn.onclick = () => {
        if (isSel) {
          convertHandwritingToTyped(v, { page: pageIndex, strokes: v.semSel.strokes, box: v.semSel.box, text: ta.value });
        } else {
          const keys = new Set((sem && Array.isArray(sem.lines) ? sem.lines.flatMap(l => l.strokes || []) : []));
          const matched = keys.size
            ? pg.strokes.filter(s => keys.has(F.strokeKey(s, pageIndex)))
            : (window.InkSemantics ? window.InkSemantics.analyzePage(pg, { pageIndex }).lines.flatMap(l => l.feats.map(f => f.stroke)) : pg.strokes.slice());
          convertHandwritingToTyped(v, { page: pageIndex, strokes: matched, text: ta.value });
        }
      };
      footEl.appendChild(typedBtn);
    }

    if (isSel) {
      const backBtn = document.createElement('button');
      backBtn.type = 'button';
      backBtn.textContent = 'Page text';
      backBtn.onclick = () => { v.semSel = null; paintSemPanel(v); };
      footEl.appendChild(backBtn);
    }
  }

  // ---- what covers the writing area (the app's holes) ----
  // The app's fast layer takes the pen anywhere in the writing area's
  // rectangle. Anything of the page over that rectangle (a menu dropping
  // from the side list or the toolbar, a dialog, a drawer, the lasso's
  // selection and its buttons) must get the pen instead, or a tap there
  // draws a line (seen on the AINOTE with the side list's menus).
  //
  // What covers it is found from what changes: an element added, shown or
  // moved (a MutationObserver, on this page and on the shell around it) is a
  // candidate when it lies over the area and is not part of it; it is a
  // cover when the browser says it is on top at a few points of that
  // overlap. Covers are checked again at every change and dropped when
  // gone. A grid of hit tests over the whole area was tried first: 230 to
  // 330 ms each time on the AINOTE, too slow to run on every change.
  // The app is told the covers (setHoles); an older app gives the page the
  // pen while anything covers the area.
  function holesSoon(v, ms = 60) {
    if (!v || v.disposed) return;
    // Throttled, not debounced: a stream of changes (a conversation beside
    // writing its answer) must not put the update off forever.
    const due = performance.now() + ms;
    if (v.holesTimer && v.holesDue <= due) return;
    clearTimeout(v.holesTimer);
    v.holesDue = due;
    v.holesTimer = setTimeout(() => { v.holesTimer = 0; updateHoles(v); }, ms);
  }
  function updateHoles(v) {
    if (v.disposed || !v.note) return;
    if (v.draw || v.drag || v.lasso) return holesSoon(v, 250); // never while the pen is busy
    const t0 = performance.now();
    const next = computeHoles(v);
    const ms = performance.now() - t0;
    const key = JSON.stringify(next);
    if (key === v.holesKey) return;
    v.holesKey = key; v.holes = next;
    invalidateStageCache(v);
    logLine(v, { event: 'holes', n: next.length, ms: Math.round(ms * 10) / 10, rects: next });
    native(v, !v.root.querySelector('.ink-pop:not([hidden])'), { regionOnly: !!v.nativeOn === nativeWanted(v) });
  }
  function nativeWanted(v) {
    const n = nativeInk();
    if (!n || v.webPen || v.ws.readOnly || v.lab) return false;
    const precise = typeof n.setHoles === 'function';
    return !v.root.querySelector('.ink-pop:not([hidden])') && v.tool !== 'text' && v.tool !== 'pan' && !v.converting && (precise || (v.tool !== 'lasso' && !(v.holes && v.holes.length)));
  }
  // The shell around the frame (the encrypted link), when there is one: its
  // document and where the frame sits in it.
  function shellOf() {
    try {
      if (window.parent === window || window.parent !== window.top) return null;
      const off = frameOffset();
      return off ? { doc: window.top.document, frame: window.frameElement, off } : null;
    } catch { return null; }
  }
  // Is this element (or one of its) a candidate cover: outside the writing
  // area and not one of its ancestors? An ancestor that changed (a class on
  // the body showing a drawer) stands for its positioned children.
  function candidates(v, el, into) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return;
    if (el === v.localCursorEl || el === v.canvas || el === v.predict) return;
    if (v.scroll.contains(el)) return;
    if (el.contains(v.scroll) || (el.ownerDocument !== document && el.contains(window.frameElement))) {
      const kids = el.children;
      for (let i = 0; i < kids.length && i < 120; i++) {
        const c = kids[i];
        if (c.contains(v.scroll) || (c.ownerDocument !== document && c.contains(window.frameElement))) continue;
        const pos = getComputedStyle(c).position;
        if (pos === 'fixed' || pos === 'absolute' || pos === 'sticky') into.add(c);
      }
      return;
    }
    into.add(el);
  }
  // Where an element (with whatever hangs from it: a menu's list is often
  // an absolute child outside its box) overlaps the writing area, in this
  // page's css pixels; null when it does not.
  function coverBox(v, el, area, shell) {
    if (!el.isConnected) return null;
    const dx = el.ownerDocument === document ? 0 : -shell.off[0], dy = el.ownerDocument === document ? 0 : -shell.off[1];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const add = r => { if (r.width > 0 && r.height > 0) { x0 = Math.min(x0, r.left + dx); y0 = Math.min(y0, r.top + dy); x1 = Math.max(x1, r.right + dx); y1 = Math.max(y1, r.bottom + dy); } };
    add(el.getBoundingClientRect());
    const all = el.getElementsByTagName('*');
    for (let i = 0; i < all.length && i < 300; i++) add(all[i].getBoundingClientRect());
    const box = [Math.max(x0, area.left), Math.max(y0, area.top), Math.min(x1, area.right), Math.min(y1, area.bottom)];
    return box[2] > box[0] + 1 && box[3] > box[1] + 1 ? box : null;
  }
  // On top somewhere in that overlap: the browser's own answer at a 3×3 of points.
  function onTop(v, el, box, shell) {
    const local = el.ownerDocument === document;
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
      const x = box[0] + (box[2] - box[0]) * (0.15 + 0.35 * i), y = box[1] + (box[3] - box[1]) * (0.15 + 0.35 * j);
      const hit = local ? document.elementFromPoint(x, y) : shell.doc.elementFromPoint(x + shell.off[0], y + shell.off[1]);
      if (hit && (hit === el || el.contains(hit)) && !(local && v.scroll.contains(hit))) return true;
    }
    return false;
  }
  function computeHoles(v) {
    const area = v.scroll.getBoundingClientRect(), shell = shellOf();
    v.covers ||= new Set();
    for (const el of v.coverCands || []) v.covers.add(el);
    v.coverCands = new Set();
    const out = [];
    for (const el of [...v.covers]) {
      if (el.ownerDocument !== document && !shell) { v.covers.delete(el); continue; }
      const box = coverBox(v, el, area, shell);
      if (!box || !onTop(v, el, box, shell)) { v.covers.delete(el); continue; }
      out.push(box.map((n, k) => Math.round(k < 2 ? n - 4 : n + 4)));
    }
    // The HUD, lasso frame/buttons, paste bar, and active text box.
    for (const el of [v.hud, v.sel && v.sel.el, v.sel && v.sel.bar, v.pasteBar, v.edit && v.edit.ta]) {
      if (!el || !el.isConnected || el.hidden) continue;
      const q = el.getBoundingClientRect(), pad = el === (v.sel && v.sel.el) ? 8 : 4;
      if (q.width <= 0 || q.height <= 0) continue;
      out.push([q.left - pad, q.top - pad, q.right + pad, q.bottom + pad].map(Math.round));
    }
    return out.slice(0, 48);
  }
  function holesText(v, ox, oy) {
    return (v.holes || []).map(q => [q[0] + ox, q[1] + oy, q[2] + ox, q[3] + oy].join(',')).join(';');
  }
  // What can change the cover: anything added, shown, hidden or moved in
  // the page or the shell around it. Changes far from the writing area (a
  // conversation beside, streaming) cost one rectangle each and no more.
  function watchHoles(v) {
    const area = () => v.scroll.getBoundingClientRect();
    const isDrawingLayer = el => {
      if (!el || el.nodeType !== 1) return false;
      if (el === v.localCursorEl || el === v.canvas || el === v.predict || el === v.board || el === v.remoteBoard || el === v.camLayer) return true;
      return v.scroll.contains(el) && !el.closest('.ink-sel, .ink-sel-bar, .ink-type, .ink-tidy-bar, .ink-sem-panel');
    };
    const touchesOverlayNode = nodes => {
      for (const n of nodes) {
        if (n.nodeType === 1 && n.matches?.('.ink-sel, .ink-sel-bar, .ink-type, .ink-tidy-bar, .ink-sem-panel')) return true;
      }
      return false;
    };
    const mo = new MutationObserver(recs => {
      let relevant = false;
      const into = v.coverCands ||= new Set();
      const before = into.size;
      for (let i = 0; i < recs.length && i < 60; i++) {
        const r = recs[i];
        if (isDrawingLayer(r.target)) {
          if (r.type !== 'childList' || (!touchesOverlayNode(r.addedNodes) && !touchesOverlayNode(r.removedNodes))) continue;
        }
        relevant = true;
        if (r.type === 'childList') { for (const n of r.addedNodes) candidates(v, n.nodeType === 1 ? n : null, into); }
        else candidates(v, r.target, into);
      }
      if (!relevant) return;
      const any = !!(v.covers && v.covers.size);
      // Only those over the area count; the rest are forgotten now.
      if (into.size > before) {
        const a = area(), shell = shellOf();
        for (const el of [...into]) if (!coverBox(v, el, a, shell)) into.delete(el);
      }
      if (any || into.size) holesSoon(v, 80);
    });
    const opts = { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'hidden', 'open', 'style', 'aria-expanded'] };
    mo.observe(document.body, opts);
    try { if (window.top !== window && window.top.document.body) mo.observe(window.top.document.body, opts); } catch {}
    // From the start, not only after a change: the note's own header (its
    // tools can wrap over the note's top edge) and whatever floats over the
    // page (the ▤ button, a drawer left open).
    const seed = () => {
      const into = v.coverCands ||= new Set();
      const head = v.root.querySelector('.ink-head');
      if (head) into.add(head);
      candidates(v, document.body, into);
      try { if (window.top !== window) candidates(v, window.top.document.body, into); } catch {}
    };
    seed();
    v.seedCovers = seed;
    const resize = () => { clearCorner(v); seed(); holesSoon(v, 120); };
    window.addEventListener('resize', resize);
    v.cleanups.push(() => { mo.disconnect(); window.removeEventListener('resize', resize); clearTimeout(v.holesTimer); });
    holesSoon(v, 0);
  }

  // ---- the Android app's pen nib ----
  // On the app, the pen is the app's (InkOverlay.kt): it draws the live line
  // itself, on the e-ink panel's own overlay where the device has one (the
  // /dev/ebc nib of the handwriting keyboard), else on a view over the page,
  // and hands each finished line here. The page settles it, paints it, and
  // says so (strokeDrawn); the app then wipes its nib once the pen has
  // rested, so the panel only ever shows one copy of a line.
  // Only an app that confines the pen to a rectangle (setRegion) is used: an
  // older one took the pen over the toolbar too.
  //
  // Through the encrypted link this page is a frame of the app's shell
  // (anywhere/public/shell.js), on the same site, so it can read where it
  // sits; the app's coordinates are the window's, so the region goes out
  // shifted by the frame's corner and lines come back shifted the other
  // way. This page once refused the app's pen in any frame, and every line
  // on the AINOTE took the slow path (the page, ~43 points a second, the
  // panel's full refresh): the pen log of 10 Oct showed fastNib false with
  // the current app. A frame of another site, whose place cannot be read,
  // still keeps the page's pen.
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
    return n && typeof n.setRegion === 'function' && frameOffset() ? n : null;
  }
  function native(v, want, { regionOnly = false } = {}) {
    const n = nativeInk();
    if (!n) return;
    try {
      // The lasso is the page's: it draws its own dashed loop and needs every
      // tap (a selection's buttons, a drag), not a line from the app.
      // The app's fast layer draws the lasso's loop too, once it can leave
      // the covered parts (the selection, its buttons) to the page: an app
      // with setHoles (0.3.8). An older one: the page has the lasso, and
      // the pen whenever anything covers the writing area.
      const precise = typeof n.setHoles === 'function';
      const popOpen = !!v.root.querySelector('.ink-pop:not([hidden])');
      const regionOk = want && !v.disposed && !!v.note && !popOpen;
      // The Text tool's taps are the page's (where the text goes), and so is
      // the pen while an empty note becomes a typed one.
      const on = regionOk && !v.webPen && !v.ws.readOnly && !v.lab && v.tool !== 'text' && v.tool !== 'pan' && !v.converting && (precise || (v.tool !== 'lasso' && !(v.holes && v.holes.length)));
      v.nativeOn = on;
      if (regionOk) {
        const r = v.scroll.getBoundingClientRect(), [ox, oy] = frameOffset();
        // The page's css pixel in device pixels, so the app maps the region and
        // the lines with the page's own ratio, not one it assumes.
        n.setPixelRatio?.(devicePixelRatio);
        n.setRegion(Math.round(r.left + ox), Math.round(r.top + oy), Math.round(r.right + ox), Math.round(r.bottom + oy));
        if (precise) n.setHoles(holesText(v, ox, oy));
      }
      if (!on) { if (!regionOnly) { n.setEnabled(false); } return; }
      if (!regionOnly) { n.setErase(v.tool === 'eraser'); n.setWidth?.(v.tool === 'lasso' ? 1.6 : v.width * v.scale); nativePen(v, n); if (typicalP) n.setPressureTypical?.(typicalP); n.setEnabled(true); }
    } catch {}
  }
  // The pen in hand, for the app's live line (app 0.3.7+; an older app draws
  // every pen as a ballpoint while the pen moves, and the page shows the
  // real pen once it lifts). tone: how the e-ink nib fills it, as black
  // dots: 0 solid; else a density in sixteenths, + 256 for a pencil's
  // random grain instead of an even screen; -1: no live line (white ink,
  // which the overlay cannot show). argb: the colour where the app draws
  // the line as a view (phones).
  function nativePen(v, n) {
    if (typeof n.setPen !== 'function') return;
    // Dotted (ebc_nib.c TONE_DOT): a loop never looks like ink. An app
    // before 0.3.9 does not know dots and draws its dashes.
    if (v.tool === 'lasso') { try { n.setPen('lasso', 0x200 | 0x800, 0xff000000 | 0); } catch {} return; }
    const pen = F.PENS[v.penId] || F.PENS.ballpoint;
    const c = v.color;
    const density = F.appearance({pen:v.penId,brush:v.brush}).opacity;
    const grey = Math.max(2,Math.round(16*(1-greyChannel(c)/255)*density));
    try {
      const [light,normal,firm] = v.brush?.curve || [0,0,0];
      n.setForceProfile?.(light,normal,firm,v.brush?.depth ?? 1);
      n.setBrush?.(v.brush?.pressure ?? 1, v.brush?.tilt ?? 1);
      n.setMaterial?.(v.brush?.flow ?? 1, v.brush?.flex ?? 1, v.brush?.angle ?? 0, v.brush?.load ?? (v.penId==='dry' ? .55 : 1), v.scale);
    } catch {}
    let tone = grey === 16 ? 0 : grey;
    if (c === '#ffffff') tone = -1;
    else if (pen.fill === 'grain') tone = 256 + Math.max(2,Math.round(grey * (1-.65*(v.brush?.grain ?? pen.grain ?? .6))));
    else if (pen.fill === 'highlight') tone = 4;
    const hex = (c || (pen.fill === 'highlight' ? highlightColor(v) : '#000000')).replace('#', '');
    const alpha = Math.round(density * (pen.fill === 'highlight' ? 0x66 : pen.fill === 'grain' ? 0xcc : 0xff));
    try { n.setPen(v.penId || 'ballpoint', tone, (alpha * 0x1000000 + parseInt(hex, 16)) | 0); } catch {}
  }
  // A line the app drew: "x,y[,pressure[,ms]] …" in the page's css pixels.
  // pen: the pen the app drew it with (0.3.8); "lasso" is a selection loop.
  function acceptPacked(packed, erase, pen) {
    const v = view;
    if (!v || v.disposed || !v.note || v.ws.readOnly) return;
    const pts = [], [ox, oy] = frameOffset() || [0, 0];
    for (const part of String(packed || '').split(' ')) {
      const n = part.split(',').map(Number);
      if (n.length >= 2 && Number.isFinite(n[0]) && Number.isFinite(n[1])) { n[0] -= ox; n[1] -= oy; pts.push(n); }
    }
    if (!pts.length) return;
    // The pen wrote while a text was open: the text is done, the pen writes.
    if (pen !== 'lasso') commitEdit(v);
    const i = pageAt(v, pts[0][1]);
    const rect = surfaceRect(v, i);
    const cam = isCanvas(v) ? { x: v.cam.x, y: v.cam.y, zoom: v.cam.zoom } : null;
    if (pen === 'lasso') {
      const poly = [];
      for (const [cx, cy] of pts) poly.push(...toWorld(v, rect, cx, cy, cam));
      lassoFinish(v, i, poly);
      // The dashed loop on the panel goes now: the selection's frame replaces it.
      try { nativeInk()?.clearLive(); } catch {}
      return;
    }
    if (isCanvas(v)) { userMoved(v); broadcastView(v, true, true); }
    if (erase || v.tool === 'eraser') {
      const items = [], radius = eraseRadius(v);
      let last = null;
      for (const [cx, cy] of pts) {
        const [x, y] = toWorld(v, rect, cx, cy, cam);
        const [lx, ly] = last || [x, y];
        const steps = Math.max(1, Math.ceil(Math.hypot(x - lx, y - ly) / (radius * 0.8)));
        for (let k = 1; k <= steps; k++) eraseNear(v, i, lx + (x - lx) * k / steps, ly + (y - ly) * k / steps, items);
        last = [x, y];
      }
      finishErase(v, i, items);
    } else {
      const flat = [];
      const source = {pen:pen || v.penId, color:v.color, brush:v.brush};
      for (const [cx, cy, p, ms, tilt, az] of pts) {
        const [x,y]=toWorld(v, rect, cx, cy, cam);
        const q=Number.isFinite(p) && p>0 ? Math.min(1,p) : (flat.at(-1) ?? .5);
        flat.push(x,y,q);
        recordSample(source,x,y,q,ms,tilt,az);
        if (tilt>0) v.tiltSeen=true;
      }
      const t = pts[pts.length - 1][3];
      const dur = Number.isFinite(t) ? t : 0;
      const d = { kind: 'pen', pts: flat };
      if (flat.length === 3 && dur < TAP_MIN_MS) { if (v.preview) v.live?.preview(null); logStroke(v, d, 'app', { dropped: 'tap ' + dur + ' ms', dur }); }
      else {
        const raw = flat.filter((_, k) => k % 3 === 2);
        const stroke = penStroke(source, { pts: F.settle((F.penOf(source).absolute || source.brush?.curve) ? flat : normalise(flat.slice(), 'pen'), { minStep: 0.6 / v.scale, follow: source.brush?.smoothing }), w: v.width, t0: Date.now() - dur, dur });
        addStroke(v, i, stroke);
        logStroke(v, d, 'app', { raw, dur });
        try { nativeInk()?.setPressureTypical?.(typicalP); } catch {}
      }
    }
    v.preview = null;
    if (v.cursorSentKey === 'wet') v.cursorSentKey = '';
    // Once the page has shown it, the app may wipe its own copy.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const n = nativeInk();
      try { if (n && typeof n.strokeDrawn === 'function') n.strokeDrawn(); else n?.clearAll(); } catch {}
    }));
  }
  window.fileInkAcceptPacked = acceptPacked;

  window.InkNotes = { isInkPath: F.isInkPath, mount, create, penSeen, acceptPacked, keyHelp, noteTitle,
    artSvg: (i,vector) => view && artSvg(view, i,vector), pageImage: (i, opts) => view && pageImage(view, i, opts), get current() { return view; } };
})();
