'use strict';
// Interactive Variable Explorer for Chattering's Markdown/rat notebooks.
//
// Powers:
// - The Variables side drawer (.doc-vars): overview list + inline explorer
// - Full Variable Viewer modal (RStudio View()-style) for wide DataFrames,
//   arrays, images, and deep trees
// - Rich hover tooltips in code cells (with one-click Explore)
// - Breadcrumb path navigation, lazy tree expansion, server-paged sorting &
//   filtering on live Python / R / Julia / JS objects via /api/doc/inspect
(function () {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const fmtInt = n => (Number.isFinite(Number(n)) ? Number(n).toLocaleString() : String(n ?? ''));

  // Split a path expression like `cfg['models'][0].weights` or `df$score`
  // into clickable breadcrumb segments [{ label, path }].
  function parseBreadcrumbs(expr, lang = 'py') {
    const s = String(expr || '').trim();
    if (!s) return [];
    const segs = [];
    let i = 0;
    const isR = lang === 'r';
    const rootRe = isR ? /^[\p{L}._][\p{L}\p{N}._]*/u : /^[\p{L}_$][\p{L}\p{N}_$!]*/u;
    const m = s.match(rootRe);
    if (!m) return [{ label: s, path: s }];
    i = m[0].length;
    segs.push({ label: m[0], path: s.slice(0, i) });
    while (i < s.length) {
      if (isR && (s.startsWith(':::', i) || s.startsWith('::', i) || s[i] === '$' || s[i] === '@')) {
        const opLen = s.startsWith(':::', i) ? 3 : s.startsWith('::', i) ? 2 : 1;
        const rest = s.slice(i + opLen).match(/^[\p{L}._][\p{L}\p{N}._]*/u);
        if (!rest) break;
        const label = s.slice(i, i + opLen + rest[0].length);
        i += opLen + rest[0].length;
        segs.push({ label, path: s.slice(0, i) });
      } else if (!isR && s[i] === '.') {
        const rest = s.slice(i + 1).match(/^[\p{L}_$][\p{L}\p{N}_$!]*/u);
        if (!rest) break;
        const label = '.' + rest[0];
        i += 1 + rest[0].length;
        segs.push({ label, path: s.slice(0, i) });
      } else if (s[i] === '[') {
        let depth = 0, quote = null, j = i;
        while (j < s.length) {
          const ch = s[j];
          if (quote) {
            if (ch === '\\') { j += 2; continue; }
            if (ch === quote) quote = null;
          } else {
            if (ch === '"' || ch === "'") quote = ch;
            else if (ch === '[') depth++;
            else if (ch === ']') { depth--; if (depth === 0) { j++; break; } }
          }
          j++;
        }
        if (j <= i) break;
        const label = s.slice(i, j);
        i = j;
        segs.push({ label, path: s.slice(0, i) });
      } else {
        segs.push({ label: s.slice(i), path: s });
        break;
      }
    }
    return segs;
  }

  const AUDIO_SR_KEY = 'chattering.docAudioSr';
  const AUDIO_RATES = [8000, 16000, 22050, 24000, 32000, 44100, 48000];
  const AUDIO_EXT_RE = /\.(wav|mp3|ogg|oga|opus|m4a|aac|flac|weba)$/i;
  const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|avif|bmp|svg|ico)$/i;
  const VIDEO_EXT_RE = /\.(mp4|m4v|webm|ogv|mov)$/i;

  function savedAudioSr() {
    try {
      const n = Number(localStorage.getItem(AUDIO_SR_KEY));
      if (Number.isFinite(n) && n >= 4000 && n <= 192000) return Math.round(n);
    } catch {}
    return 24000;
  }

  function mediaKindForPath(p) {
    const s = String(p || '');
    if (AUDIO_EXT_RE.test(s)) return 'audio';
    if (IMAGE_EXT_RE.test(s)) return 'image';
    if (VIDEO_EXT_RE.test(s)) return 'video';
    if (/\.pdf$/i.test(s)) return 'pdf';
    return 'file';
  }

  function disposeHostMedia(host) {
    if (!host || !host._nvCleanups) return;
    for (const fn of host._nvCleanups) { try { fn(); } catch {} }
    host._nvCleanups = [];
  }

  function ensureState(st) {
    if (!st.explorer) {
      st.explorer = {
        expr: null,
        lang: null,
        data: null,
        filePreview: null,  // direct file preview (from clicking a notebook media link)
        loading: false,
        error: null,
        tab: 'data',        // 'data' | 'columns' | 'raw'
        arrayTab: null,     // null (auto) | 'audio' | 'image' | 'data' | 'raw'
        audioSr: savedAudioSr(),
        audioSrManual: false,
        audioNormalize: false,
        imgCmap: 'viridis',
        imgTranspose: false,
        mediaNonce: 0,
        offset: 0,
        limit: 100,
        colOffset: 0,
        colLimit: 50,
        sortCol: null,
        sortDir: 'asc',
        filter: '',
        colFilter: null,    // { col, query }
        sliceIndices: [],
        heatmap: false,
        jsonRaw: false,
        selectedCell: null, // { row, col, value }
        expanded: new Map(),// child path -> { open, loading, data, error }
        modalOpen: false,
        seq: 0,
      };
    }
    return st.explorer;
  }

  function copyText(text, label = 'copied') {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(String(text)).then(() => {
        if (typeof toast === 'function') toast('✓ ' + label);
      }).catch(() => {});
    }
  }

  function isInspectClickOn() {
    try { return localStorage.getItem('chattering.docInspectClick') === '1'; } catch { return false; }
  }

  function setInspectClickMode(st, on) {
    const next = !!on;
    try { localStorage.setItem('chattering.docInspectClick', next ? '1' : '0'); } catch {}
    if (st && st.editor && st.editor.setInspectClickMode) st.editor.setInspectClickMode(next);
    document.querySelectorAll('.doc-vars-inspect-toggle').forEach(b => {
      b.classList.toggle('on', next);
      b.setAttribute('aria-pressed', String(next));
    });
    const menuBtn = document.getElementById('docInspectClickMenu');
    if (menuBtn) menuBtn.classList.toggle('on', next);
    if (typeof toast === 'function') {
      toast(next ? 'Click-to-inspect on — click any variable in a code cell to explore it' : 'Click-to-inspect off — Alt+Click or Ctrl+Click still explores variables');
    }
    return next;
  }

  async function apiInspect(st, params) {
    const lang = params.lang || (typeof docKernelLang === 'function' ? docKernelLang(st) : 'py');
    const body = {
      doc: st.path,
      lang,
      expr: params.expr,
      offset: params.offset || 0,
      limit: params.limit || 100,
      colOffset: params.colOffset || 0,
      colLimit: params.colLimit || 50,
      sortCol: params.sortCol || null,
      sortDir: params.sortDir || 'asc',
      filter: params.filter || '',
      colFilter: params.colFilter || null,
      sliceIndices: params.sliceIndices || [],
    };
    const res = await fetch('/api/doc/inspect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.json();
  }

  const DRAWER_W_KEY = 'chattering.docVarsWidth';
  const DRAWER_H_KEY = 'chattering.docVarsHeight';
  const DRAWER_MIN_W = 240;
  const DRAWER_MIN_EDITOR_W = 220;
  const DRAWER_MIN_H = 140;
  const DRAWER_MIN_EDITOR_H = 140;

  function applySavedDrawerSize(panel) {
    try {
      const w = Number(localStorage.getItem(DRAWER_W_KEY));
      if (Number.isFinite(w) && w >= DRAWER_MIN_W) panel.style.setProperty('--doc-vars-w', Math.round(w) + 'px');
      const h = Number(localStorage.getItem(DRAWER_H_KEY));
      if (Number.isFinite(h) && h >= DRAWER_MIN_H) panel.style.setProperty('--doc-vars-h', Math.round(h) + 'px');
    } catch {}
  }

  function wireDrawerResize(st, body, panel, grip) {
    const isStacked = () => getComputedStyle(body).flexDirection === 'column';
    const bounds = stacked => {
      const rect = body.getBoundingClientRect();
      if (stacked) return { rect, min: DRAWER_MIN_H, max: Math.max(DRAWER_MIN_H, Math.floor(rect.height - DRAWER_MIN_EDITOR_H)) };
      return { rect, min: DRAWER_MIN_W, max: Math.max(DRAWER_MIN_W, Math.floor(rect.width - DRAWER_MIN_EDITOR_W)) };
    };
    const updateAria = (stacked, value, min, max) => {
      grip.setAttribute('aria-orientation', stacked ? 'horizontal' : 'vertical');
      grip.setAttribute('aria-valuemin', String(min));
      grip.setAttribute('aria-valuemax', String(max));
      grip.setAttribute('aria-valuenow', String(Math.round(value)));
    };
    const setSize = (px, { stacked = isStacked(), persist = false } = {}) => {
      const { min, max } = bounds(stacked);
      const clamped = Math.max(min, Math.min(max, Math.round(px)));
      panel.style.setProperty(stacked ? '--doc-vars-h' : '--doc-vars-w', clamped + 'px');
      updateAria(stacked, clamped, min, max);
      if (persist) {
        try { localStorage.setItem(stacked ? DRAWER_H_KEY : DRAWER_W_KEY, String(clamped)); } catch {}
      }
      return clamped;
    };
    const resetSize = () => {
      const stacked = isStacked();
      panel.style.removeProperty(stacked ? '--doc-vars-h' : '--doc-vars-w');
      try { localStorage.removeItem(stacked ? DRAWER_H_KEY : DRAWER_W_KEY); } catch {}
      const { min, max } = bounds(stacked);
      const cur = stacked ? panel.getBoundingClientRect().height : panel.getBoundingClientRect().width;
      updateAria(stacked, cur, min, max);
      try { st.editor?.view?.requestMeasure(); } catch {}
    };

    grip.addEventListener('pointerdown', e => {
      if (e.button > 0) return;
      e.preventDefault();
      const stacked = isStacked();
      let moved = false;
      let lastPx = stacked ? panel.getBoundingClientRect().height : panel.getBoundingClientRect().width;
      try { grip.setPointerCapture(e.pointerId); } catch {}
      panel.classList.add('is-resizing');
      document.body.classList.add('doc-vars-resizing');
      if (stacked) document.body.classList.add('doc-vars-resizing-v');

      const onMove = ev => {
        moved = true;
        const rect = body.getBoundingClientRect();
        const raw = stacked ? (rect.bottom - ev.clientY) : (rect.right - ev.clientX);
        lastPx = setSize(raw, { stacked, persist: false });
      };
      const finish = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        window.removeEventListener('blur', finish);
        panel.classList.remove('is-resizing');
        document.body.classList.remove('doc-vars-resizing', 'doc-vars-resizing-v');
        if (moved) {
          setSize(lastPx, { stacked, persist: true });
          try { st.editor?.view?.requestMeasure(); } catch {}
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
      window.addEventListener('blur', finish);
    });

    grip.addEventListener('dblclick', e => {
      e.preventDefault();
      resetSize();
    });

    grip.addEventListener('keydown', e => {
      const stacked = isStacked();
      const step = e.shiftKey ? 120 : 40;
      if (e.key === 'Home') { e.preventDefault(); resetSize(); return; }
      const cur = stacked ? panel.getBoundingClientRect().height : panel.getBoundingClientRect().width;
      if (!stacked && e.key === 'ArrowLeft') { e.preventDefault(); setSize(cur + step, { stacked, persist: true }); }
      else if (!stacked && e.key === 'ArrowRight') { e.preventDefault(); setSize(cur - step, { stacked, persist: true }); }
      else if (stacked && e.key === 'ArrowUp') { e.preventDefault(); setSize(cur + step, { stacked, persist: true }); }
      else if (stacked && e.key === 'ArrowDown') { e.preventDefault(); setSize(cur - step, { stacked, persist: true }); }
      else return;
      try { st.editor?.view?.requestMeasure(); } catch {}
    });

    const stacked = isStacked();
    const { min, max } = bounds(stacked);
    const cur = stacked ? panel.getBoundingClientRect().height : panel.getBoundingClientRect().width;
    updateAria(stacked, cur, min, max);
  }

  // Open or close the Variables drawer. Preserves existing DOM class names
  // (.doc-vars, .doc-var, .v-name, .v-type, .v-preview, .doc-vars-filter)
  // so existing layouts and tests stay 100% compatible.
  function toggleDrawer(st, open = !st.varsOpen, { skipInspect = false } = {}) {
    if (!st || (typeof docState !== 'undefined' && docState !== st)) return;
    const body = document.querySelector('.doc-view .doc-body');
    if (!body) return;
    st.varsOpen = open;
    try { localStorage.setItem('chattering.docVars', open ? 'open' : 'closed'); } catch {}
    let panel = body.querySelector('.doc-vars');
    if (!open) {
      disposeHostMedia(panel?.querySelector('.doc-vars-explorer'));
      panel?.remove();
      return;
    }
    if (!panel) {
      panel = document.createElement('aside');
      panel.className = 'doc-vars';
      panel.setAttribute('aria-label', 'Variables');
      applySavedDrawerSize(panel);
      const clickOn = isInspectClickOn();
      panel.innerHTML = `<div class="doc-vars-resize" role="separator" aria-orientation="vertical" aria-label="Resize variables panel" tabindex="0" title="Drag to resize · double-click to reset"></div>
        <div class="doc-vars-head">
          <b>Variables</b><span class="doc-vars-meta"></span>
          <button type="button" class="ghost doc-vars-inspect-toggle${clickOn ? ' on' : ''}" aria-pressed="${clickOn}" title="When on, a plain click on any variable inside a code cell opens it here (Alt+Click / Ctrl+Click always work)">⌖</button>
          <button type="button" class="ghost doc-vars-refresh" title="Ask the kernel again">↻</button>
          <button type="button" class="ghost doc-vars-close" title="Close">×</button>
        </div>
        <div class="doc-vars-overview">
          <input class="doc-vars-filter" type="search" placeholder="Filter by name or type" aria-label="Filter variables">
          <div class="doc-vars-list"></div>
        </div>
        <div class="doc-vars-explorer" hidden></div>`;
      body.appendChild(panel);
      wireDrawerResize(st, body, panel, panel.querySelector('.doc-vars-resize'));
      panel.querySelector('.doc-vars-close').onclick = () => toggleDrawer(st, false);
      panel.querySelector('.doc-vars-refresh').onclick = () => refresh(st);
      panel.querySelector('.doc-vars-inspect-toggle').onclick = () => setInspectClickMode(st, !isInspectClickOn());
      panel.querySelector('.doc-vars-filter').oninput = () => renderOverview(st);
    }
    if (st.editor && st.editor.setInspectClickMode) st.editor.setInspectClickMode(isInspectClickOn());
    const ex = ensureState(st);
    if ((ex.expr || ex.filePreview) && !ex.modalOpen) renderAll(st);
    refresh(st, { skipInspect });
  }

  let overviewSeq = 0;
  async function refresh(st, { skipInspect = false } = {}) {
    if (!st || (typeof docState !== 'undefined' && docState !== st)) return;
    const ex = ensureState(st);
    const panel = document.querySelector('.doc-view .doc-vars');
    if (panel && st.varsOpen) {
      const seq = ++overviewSeq;
      panel.querySelector('.doc-vars-list')?.classList.add('is-stale');
      let r;
      try {
        r = await (await fetch('/api/doc/variables?' + new URLSearchParams({ doc: st.path, lang: docKernelLang(st) }))).json();
      } catch {
        r = { error: 'network failure' };
      }
      if (seq !== overviewSeq || (typeof docState !== 'undefined' && docState !== st) || !panel.isConnected) return;
      if (r.busy) {
        st.varsNote = 'a cell is running — the list refreshes when it ends';
        renderOverview(st, { stale: true });
      } else {
        st.vars = r.vars || [];
        st.varsKernel = r.kernel || null;
        st.varsNote = r.error ? r.error : r.ratMissing ? r.error : !r.running ? 'The kernel is not running. Run a cell to start it.' : st.vars.length ? '' : 'No variables yet.';
        renderOverview(st);
      }
    }
    if (!skipInspect && ex.expr && (st.varsOpen || ex.modalOpen)) {
      await fetchInspected(st, { preservePage: true });
    }
  }

  function kindBadge(type) {
    const t = String(type || '').toLowerCase();
    if (t.includes('dataframe') || t.includes('data.frame') || t.includes('tbl') || t === 'table' || t === 'series') return 'table';
    if (t.includes('ndarray') || t.includes('tensor') || t.includes('array') || t.includes('matrix')) return 'array';
    if (t.includes('image')) return 'image';
    if (t === 'dict' || t === 'list' || t === 'tuple' || t === 'set' || t === 'map') return 'container';
    return '';
  }

  function renderOverview(st, { stale = false } = {}) {
    const panel = document.querySelector('.doc-view .doc-vars');
    if (!panel || (typeof docState !== 'undefined' && docState !== st)) return;
    const ex = ensureState(st);
    const overviewEl = panel.querySelector('.doc-vars-overview');
    const explorerEl = panel.querySelector('.doc-vars-explorer');
    const showExplorer = Boolean((ex.expr || ex.filePreview) && !ex.modalOpen);
    if (overviewEl) overviewEl.hidden = showExplorer;
    if (explorerEl) explorerEl.hidden = !showExplorer;

    const k = st.varsKernel;
    const metaEl = panel.querySelector('.doc-vars-meta');
    if (metaEl) metaEl.textContent = k ? [k.name, (st.vars || []).length + ' · ' + (k.running ? (k.state || 'running') : 'not running')].join(' · ') : '';

    const list = panel.querySelector('.doc-vars-list');
    if (!list) return;
    list.classList.toggle('is-stale', stale);
    const q = (panel.querySelector('.doc-vars-filter')?.value || '').trim().toLowerCase();
    const rows = (st.vars || []).filter(v => !q || v.name.toLowerCase().includes(q) || v.type.toLowerCase().includes(q));
    const note = st.varsNote ? `<div class="doc-vars-note">${esc(st.varsNote)}</div>` : '';
    list.innerHTML = note + rows.map(v => {
      const badge = kindBadge(v.type);
      const canPop = badge === 'table' || badge === 'array' || badge === 'image';
      return `<div class="doc-var-row">
        <button type="button" class="doc-var" data-name="${esc(v.name)}" aria-expanded="${ex.expr === v.name}" title="Explore ${esc(v.name)}">
          <span class="v-name">${esc(v.name)}</span><span class="v-type">${esc(v.type)}</span>
          <span class="v-preview">${esc(v.preview)}</span>
        </button>${canPop ? `<button type="button" class="ghost doc-var-pop" data-pop="${esc(v.name)}" title="Open ${esc(v.name)} in full viewer">⤢</button>` : ''}
      </div>`;
    }).join('') + (!note && q && !rows.length ? '<div class="doc-vars-note">No variable matches.</div>' : '');

    const curLang = typeof docKernelLang === 'function' ? docKernelLang(st) : 'py';
    list.querySelectorAll('.doc-var').forEach(b => {
      b.onclick = () => inspect(st, b.dataset.name, { full: false, open: true, lang: curLang });
    });
    list.querySelectorAll('.doc-var-pop').forEach(b => {
      b.onclick = e => { e.stopPropagation(); inspect(st, b.dataset.pop, { full: true, open: true, lang: curLang }); };
    });
  }

  /**
   * Open the Variable Explorer directly on `expr` (from clicking a variable in
   * a code cell, clicking a hover tooltip's Explore button, or clicking a row
   * in the Variables drawer).
   */
  async function inspect(st, expr, { full = false, open = true, lang = null } = {}) {
    if (!st || !expr) return;
    const ex = ensureState(st);
    const cleanExpr = String(expr).trim();
    if (!cleanExpr) return;
    const changed = ex.expr !== cleanExpr || !!ex.filePreview || (lang && ex.lang && lang !== ex.lang);
    ex.filePreview = null;
    ex.expr = cleanExpr;
    if (lang) {
      const normLang = (typeof NotebookEnv !== 'undefined' && NotebookEnv.RUN_LANGS && NotebookEnv.RUN_LANGS[String(lang).toLowerCase()]) || lang;
      ex.lang = normLang;
      if (typeof docShowKernel === 'function') docShowKernel(st, normLang, { skipInspect: true });
    } else if (!ex.lang) {
      ex.lang = typeof docKernelLang === 'function' ? docKernelLang(st) : 'py';
    }
    if (changed) {
      ex.offset = 0;
      ex.colOffset = 0;
      ex.sortCol = null;
      ex.sortDir = 'asc';
      ex.filter = '';
      ex.colFilter = null;
      ex.sliceIndices = [];
      ex.tab = 'data';
      ex.arrayTab = null;
      ex.audioSrManual = false;
      ex.audioNormalize = false;
      ex.imgTranspose = false;
      ex.selectedCell = null;
      ex.expanded = new Map();
      ex.data = null;
      ex.error = null;
    }
    if (open && !st.varsOpen && !full) toggleDrawer(st, true, { skipInspect: true });
    if (full) ex.modalOpen = true;
    renderAll(st);
    await fetchInspected(st);
  }

  /**
   * Open a local media/file link directly inside the Explorer side panel
   * (e.g. clicking an audio or video link in a Markdown notebook keeps the
   * notebook open beside it while playing with Chattering's full player).
   */
  function inspectFile(st, absPath, { full = false, open = true, name = null } = {}) {
    if (!st || !absPath) return;
    const ex = ensureState(st);
    const p = String(absPath);
    const fileName = name || p.split(/[\\/]/).pop() || p;
    const mk = mediaKindForPath(p);
    ex.expr = null;
    ex.data = null;
    ex.error = null;
    ex.loading = false;
    ex.filePreview = { path: p, name: fileName, mediaKind: mk, rel: p };
    if (open && !st.varsOpen && !full) toggleDrawer(st, true, { skipInspect: true });
    if (full) ex.modalOpen = true;
    renderAll(st);
  }

  function backToOverview(st) {
    const ex = ensureState(st);
    ex.expr = null;
    ex.lang = null;
    ex.data = null;
    ex.filePreview = null;
    ex.error = null;
    disposeHostMedia(document.querySelector('.doc-view .doc-vars .doc-vars-explorer'));
    closeModal(st);
    renderOverview(st);
  }

  async function fetchInspected(st, { preservePage = false } = {}) {
    const ex = ensureState(st);
    if (!ex.expr) return;
    const seq = ++ex.seq;
    ex.loading = true;
    ex.error = null;
    if (!preservePage) ex.selectedCell = null;
    renderAll(st);
    let r;
    try {
      r = await apiInspect(st, {
        expr: ex.expr,
        lang: ex.lang || (typeof docKernelLang === 'function' ? docKernelLang(st) : 'py'),
        offset: ex.offset,
        limit: ex.limit,
        colOffset: ex.colOffset,
        colLimit: ex.colLimit,
        sortCol: ex.sortCol,
        sortDir: ex.sortDir,
        filter: ex.filter,
        colFilter: ex.colFilter,
        sliceIndices: ex.sliceIndices,
      });
    } catch {
      r = { error: 'network failure' };
    }
    if (seq !== ex.seq || (typeof docState !== 'undefined' && docState !== st)) return;
    ex.loading = false;
    if (r.busy) {
      ex.error = 'The kernel is busy running a cell — the viewer will refresh when it finishes.';
    } else if (r.running === false) {
      ex.error = 'The kernel is not running yet. Run a cell first to inspect live values.';
    } else if (r.error && !r.found) {
      ex.error = r.error;
      ex.data = null;
    } else if (r.found === false) {
      ex.error = r.error || (ex.expr + ' was not found in the running kernel.');
      ex.data = null;
    } else {
      ex.data = r;
      ex.error = null;
      ex.mediaNonce = (ex.mediaNonce || 0) + 1;
      if (r.array?.slice?.sliceIndices) ex.sliceIndices = [...r.array.slice.sliceIndices];
      if (r.array?.suggestedSampleRate && !ex.audioSrManual) ex.audioSr = r.array.suggestedSampleRate;
    }
    renderAll(st);
  }

  function renderAll(st) {
    const ex = ensureState(st);
    renderOverview(st);
    const panel = document.querySelector('.doc-view .doc-vars');
    const drawerHost = panel && panel.querySelector('.doc-vars-explorer');
    if (drawerHost && st.varsOpen && (ex.expr || ex.filePreview) && !ex.modalOpen) {
      drawerHost.hidden = false;
      renderExplorerInto(drawerHost, st, { isModal: false });
    } else if (drawerHost) {
      disposeHostMedia(drawerHost);
    }
    if (ex.modalOpen) {
      renderModal(st);
    } else {
      const backdrop = document.querySelector('.nv-modal-backdrop');
      if (backdrop) {
        disposeHostMedia(backdrop.querySelector('.nv-modal'));
        backdrop.remove();
      }
    }
  }

  function openModal(st) {
    const ex = ensureState(st);
    if (!ex.expr && !ex.filePreview) return;
    ex.modalOpen = true;
    renderAll(st);
  }

  function closeModal(st) {
    const ex = ensureState(st);
    if (!ex.modalOpen) return;
    ex.modalOpen = false;
    const backdrop = document.querySelector('.nv-modal-backdrop');
    if (backdrop) {
      disposeHostMedia(backdrop.querySelector('.nv-modal'));
      backdrop.remove();
    }
    renderAll(st);
    try { st.editor?.focus(); } catch {}
  }

  function renderModal(st) {
    let backdrop = document.querySelector('.nv-modal-backdrop');
    if (!backdrop) {
      backdrop = document.createElement('div');
      backdrop.className = 'nv-modal-backdrop';
      backdrop.setAttribute('role', 'dialog');
      backdrop.setAttribute('aria-modal', 'true');
      backdrop.setAttribute('aria-label', 'Variable Explorer');
      backdrop.innerHTML = '<div class="nv-modal"></div>';
      document.body.appendChild(backdrop);
      backdrop.addEventListener('mousedown', e => {
        if (e.target === backdrop) closeModal(st);
      });
      const onKey = e => {
        if (!backdrop.isConnected) { document.removeEventListener('keydown', onKey, true); return; }
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeModal(st);
        }
      };
      document.addEventListener('keydown', onKey, true);
    }
    renderExplorerInto(backdrop.querySelector('.nv-modal'), st, { isModal: true });
  }

  function renderExplorerInto(host, st, { isModal }) {
    disposeHostMedia(host);
    host._nvCleanups = [];
    const ex = ensureState(st);
    const d = ex.data;
    const fp = ex.filePreview;
    const lang = ex.lang || (d && d.lang) || 'py';
    const crumbs = fp ? [{ label: fp.name, path: null }] : parseBreadcrumbs(ex.expr, lang);

    // Preserve focus & caret when the user is typing into the table filter or expression bar.
    const active = document.activeElement;
    let restoreFocus = null;
    if (active && host.contains(active) && (active.classList.contains('nv-table-filter') || active.classList.contains('nv-expr-input'))) {
      restoreFocus = {
        cls: active.classList.contains('nv-table-filter') ? '.nv-table-filter' : '.nv-expr-input',
        start: active.selectionStart,
        end: active.selectionEnd,
      };
    }

    const crumbHtml = `<button type="button" class="nv-crumb nv-crumb-root" data-nv-back="1" title="Back to all variables">All</button>`
      + crumbs.map((c, idx) => `<span class="nv-crumb-sep">›</span>${c.path ? `<button type="button" class="nv-crumb${idx === crumbs.length - 1 ? ' is-current' : ''}" data-nv-path="${esc(c.path)}">${esc(c.label)}</button>` : `<span class="nv-crumb is-current">${esc(c.label)}</span>`}`).join('');

    const typeSummary = fp
      ? `<span class="nv-type-badge">${esc(fp.mediaKind || 'file')}</span><span class="nv-summary" title="${esc(fp.path)}">${esc(fp.path)}</span>`
      : d
        ? `<span class="nv-type-badge">${esc(d.type || d.kind || '')}</span><span class="nv-summary">${esc(d.summary || '')}</span>`
        : (ex.loading ? '<span class="nv-summary">Inspecting…</span>' : '');

    host.innerHTML = `
      <div class="nv-head">
        <div class="nv-crumbs">${crumbHtml}</div>
        <div class="nv-actions">
          ${fp ? '' : '<button type="button" class="ghost" data-nv-refresh="1" title="Refresh from kernel">↻</button>'}
          <button type="button" class="ghost" data-nv-copy-expr="1" title="${fp ? 'Copy file path' : 'Copy expression'}">copy</button>
          ${isModal
            ? '<button type="button" class="ghost" data-nv-dock="1" title="Dock back to side panel">⤡</button><button type="button" class="ghost" data-nv-close-modal="1" title="Close (Esc)">×</button>'
            : '<button type="button" class="ghost" data-nv-expand="1" title="Open in full-size viewer">⤢</button>'}
        </div>
      </div>
      ${fp ? '' : `<form class="nv-expr-form">
        <input type="text" class="nv-expr-input" value="${esc(ex.expr || '')}" spellcheck="false" aria-label="Expression to inspect" placeholder="variable, obj.attr, df['col']…">
      </form>`}
      <div class="nv-meta-bar">${typeSummary}${ex.loading && d ? ' <span class="nv-loading-dot">● updating…</span>' : ''}</div>
      <div class="nv-body"></div>`;

    host.querySelector('[data-nv-back]')?.addEventListener('click', () => backToOverview(st));
    host.querySelectorAll('[data-nv-path]').forEach(b => {
      b.onclick = () => inspect(st, b.dataset.nvPath, { full: isModal, open: !isModal, lang });
    });
    host.querySelector('[data-nv-refresh]')?.addEventListener('click', () => fetchInspected(st, { preservePage: true }));
    host.querySelector('[data-nv-copy-expr]')?.addEventListener('click', () => copyText(fp ? fp.path : ex.expr, fp ? 'copied path' : 'copied expression'));
    host.querySelector('[data-nv-expand]')?.addEventListener('click', () => openModal(st));
    host.querySelector('[data-nv-dock]')?.addEventListener('click', () => {
      if (!st.varsOpen) toggleDrawer(st, true);
      closeModal(st);
    });
    host.querySelector('[data-nv-close-modal]')?.addEventListener('click', () => closeModal(st));
    host.querySelector('.nv-expr-form')?.addEventListener('submit', e => {
      e.preventDefault();
      const val = host.querySelector('.nv-expr-input')?.value.trim();
      if (val) inspect(st, val, { full: isModal, open: !isModal, lang });
    });

    const body = host.querySelector('.nv-body');
    if (fp) {
      renderFileView(body, host, st, fp, { isModal });
      return;
    }
    if (ex.error && !d) {
      body.innerHTML = `<div class="nv-note">${esc(ex.error)}</div>`;
      return;
    }
    if (!d) {
      body.innerHTML = '<div class="nv-note">Asking the kernel…</div>';
      return;
    }
    if (ex.error) {
      const banner = document.createElement('div');
      banner.className = 'nv-warn-banner';
      banner.textContent = ex.error;
      body.appendChild(banner);
    }

    if (d.kind === 'table' && d.table) {
      renderTableView(body, st, d, { isModal });
    } else if (d.kind === 'array' && d.array) {
      renderArrayView(body, host, st, d, { isModal });
    } else if (d.kind === 'file' && d.file) {
      renderFileView(body, host, st, d.file, { isModal });
    } else if (d.kind === 'image' && d.image) {
      renderImageView(body, d);
    } else if (d.kind === 'text' && d.text) {
      renderTextView(body, st, d, { isModal });
    } else if ((d.kind === 'mapping' || d.kind === 'sequence' || d.kind === 'object' || d.kind === 'module') && d.children) {
      renderTreeView(body, st, d, { isModal });
    } else {
      renderScalarOrCallableView(body, d);
    }

    if (restoreFocus) {
      const target = host.querySelector(restoreFocus.cls);
      if (target) {
        try {
          target.focus({ preventScroll: true });
          if (restoreFocus.start != null) target.setSelectionRange(restoreFocus.start, restoreFocus.end);
        } catch {}
      }
    }
  }

  // ── Table / DataFrame Viewer ──────────────────────────────

  function renderTableView(body, st, d, { isModal }) {
    const ex = ensureState(st);
    const tbl = d.table;
    const tabs = document.createElement('div');
    tabs.className = 'nv-tabs';
    tabs.innerHTML = [
      ['data', 'Data'],
      ['columns', `Columns (${fmtInt(tbl.totalCols)})`],
      ['raw', 'Raw'],
    ].map(([id, label]) => `<button type="button" class="nv-tab${ex.tab === id ? ' on' : ''}" data-nv-tab="${id}">${esc(label)}</button>`).join('')
      + (!isModal ? '<button type="button" class="nv-tab nv-tab-right" data-nv-open-full="1" title="Open table in spacious full viewer">⤢ Full table</button>' : '');
    body.appendChild(tabs);
    tabs.querySelectorAll('[data-nv-tab]').forEach(b => {
      b.onclick = () => { ex.tab = b.dataset.nvTab; renderAll(st); };
    });
    tabs.querySelector('[data-nv-open-full]')?.addEventListener('click', () => openModal(st));

    if (ex.tab === 'raw') {
      const pre = document.createElement('pre');
      pre.className = 'nv-pre';
      pre.textContent = d.repr || '';
      body.appendChild(pre);
      return;
    }

    if (ex.tab === 'columns') {
      renderColumnsTab(body, st, d, { isModal });
      return;
    }

    // Data tab controls: filter + optional column filter + status.
    const bar = document.createElement('div');
    bar.className = 'nv-table-bar';
    const colOpts = `<option value="">All columns</option>`
      + (tbl.columns || []).map(c => `<option value="${esc(c.name)}"${ex.colFilter?.col === c.name ? ' selected' : ''}>${esc(c.name)}</option>`).join('');
    const currentQuery = ex.colFilter ? ex.colFilter.query : ex.filter;
    const showingFrom = tbl.filteredRows ? tbl.offset + 1 : 0;
    const showingTo = Math.min(tbl.filteredRows, tbl.offset + (tbl.rows || []).length);
    const rowLabel = tbl.filteredRows !== tbl.totalRows
      ? `${fmtInt(showingFrom)}–${fmtInt(showingTo)} of ${fmtInt(tbl.filteredRows)} (from ${fmtInt(tbl.totalRows)})`
      : `${fmtInt(showingFrom)}–${fmtInt(showingTo)} of ${fmtInt(tbl.totalRows)} rows`;

    bar.innerHTML = `<select class="nv-col-select" aria-label="Filter scope">${colOpts}</select>
      <input type="search" class="nv-table-filter" value="${esc(currentQuery)}" placeholder="filter rows…" aria-label="Filter table rows" spellcheck="false">
      <span class="nv-table-stat">${esc(rowLabel)}${tbl.filterCapped ? ' · first 500k scanned' : ''}</span>`;
    body.appendChild(bar);

    const colSel = bar.querySelector('.nv-col-select');
    const fltInput = bar.querySelector('.nv-table-filter');
    let fltTimer = 0;
    const applyFilter = () => {
      const q = fltInput.value;
      const col = colSel.value;
      if (col) { ex.colFilter = { col, query: q }; ex.filter = ''; }
      else { ex.colFilter = null; ex.filter = q; }
      ex.offset = 0;
      fetchInspected(st);
    };
    fltInput.oninput = () => { clearTimeout(fltTimer); fltTimer = setTimeout(applyFilter, 260); };
    fltInput.onkeydown = e => {
      if (e.key === 'Enter') { e.preventDefault(); clearTimeout(fltTimer); applyFilter(); }
      if (e.key === 'Escape' && fltInput.value) { e.preventDefault(); e.stopPropagation(); fltInput.value = ''; applyFilter(); }
    };
    colSel.onchange = () => { if (fltInput.value.trim() || ex.colFilter) applyFilter(); };

    // Scrollable sticky-header table.
    const scroll = document.createElement('div');
    scroll.className = 'nv-table-scroll';
    const ths = (tbl.columns || []).map(c => {
      const sorted = ex.sortCol === c.name ? (ex.sortDir === 'desc' ? 'descending' : 'ascending') : 'none';
      const arrow = sorted === 'ascending' ? '▲' : sorted === 'descending' ? '▼' : '';
      const tipParts = [c.name + ' (' + c.dtype + ')'];
      if (c.nulls != null) tipParts.push('nulls: ' + fmtInt(c.nulls));
      if (c.unique != null) tipParts.push('unique: ' + fmtInt(c.unique));
      if (c.min != null) tipParts.push(`min: ${c.min} · mean: ${c.mean ?? '?'} · max: ${c.max}`);
      return `<th scope="col" aria-sort="${sorted}" class="${c.numeric ? 'nv-num' : ''}" title="${esc(tipParts.join('\n'))}">
        <button type="button" class="nv-th-btn" data-nv-sort="${esc(c.name)}">
          <span class="nv-th-name">${esc(c.name)}</span>
          <span class="nv-th-arrow" aria-hidden="true">${arrow}</span>
          <span class="nv-th-dtype">${esc(c.dtype)}</span>
        </button>
      </th>`;
    }).join('');

    const trs = (tbl.rows || []).map((r, rIdx) => {
      const tds = (r.cells || []).map((val, cIdx) => {
        const col = tbl.columns[cIdx] || {};
        const empty = val === '';
        return `<td class="${col.numeric ? 'nv-num' : ''}${empty ? ' nv-empty' : ''}" data-nv-r="${rIdx}" data-nv-c="${cIdx}"><div class="nv-cell">${esc(val)}</div></td>`;
      }).join('');
      return `<tr><th scope="row" class="nv-rn">${esc(r.index)}</th>${tds}</tr>`;
    }).join('');

    scroll.innerHTML = `<table class="nv-table">
      <thead><tr><th scope="col" class="nv-rn">${esc(tbl.indexName || '#')}</th>${ths}</tr></thead>
      <tbody>${trs || `<tr><td class="nv-empty-row" colspan="${(tbl.columns || []).length + 1}">No matching rows.</td></tr>`}</tbody>
    </table>`;
    body.appendChild(scroll);

    scroll.querySelectorAll('[data-nv-sort]').forEach(b => {
      b.onclick = () => {
        const col = b.dataset.nvSort;
        if (ex.sortCol !== col) { ex.sortCol = col; ex.sortDir = 'asc'; }
        else if (ex.sortDir === 'asc') ex.sortDir = 'desc';
        else { ex.sortCol = null; ex.sortDir = 'asc'; }
        ex.offset = 0;
        fetchInspected(st);
      };
    });

    scroll.addEventListener('click', ev => {
      const td = ev.target.closest('td[data-nv-r]');
      if (!td) return;
      const r = tbl.rows[Number(td.dataset.nvR)];
      const col = tbl.columns[Number(td.dataset.nvC)];
      if (!r || !col) return;
      ex.selectedCell = { row: r.index, col: col.name, value: r.cells[Number(td.dataset.nvC)] ?? '' };
      paintCellDetail();
    });

    const detail = document.createElement('div');
    detail.className = 'nv-cell-detail';
    detail.hidden = !ex.selectedCell;
    body.appendChild(detail);
    function paintCellDetail() {
      if (!ex.selectedCell) { detail.hidden = true; return; }
      detail.hidden = false;
      detail.innerHTML = `<span class="nv-cd-label">[${esc(ex.selectedCell.row)}, ${esc(ex.selectedCell.col)}]</span>
        <code class="nv-cd-val">${esc(ex.selectedCell.value)}</code>
        <button type="button" class="ghost nv-cd-copy">copy</button>
        <button type="button" class="ghost nv-cd-close">×</button>`;
      detail.querySelector('.nv-cd-copy').onclick = () => copyText(ex.selectedCell.value, 'copied cell');
      detail.querySelector('.nv-cd-close').onclick = () => { ex.selectedCell = null; paintCellDetail(); };
    }
    paintCellDetail();

    // Pagination footer (rows + wide-table column paging).
    const pager = document.createElement('div');
    pager.className = 'nv-pager';
    const totalPages = Math.max(1, Math.ceil((tbl.filteredRows || 0) / tbl.limit));
    const curPage = Math.floor((tbl.offset || 0) / tbl.limit) + 1;
    const wideCols = tbl.totalCols > tbl.colLimit;
    const colStart = tbl.colOffset + 1;
    const colEnd = Math.min(tbl.totalCols, tbl.colOffset + (tbl.columns || []).length);
    pager.innerHTML = `
      <div class="nv-page-group">
        <button type="button" class="ghost" data-nv-pg="first" ${curPage <= 1 ? 'disabled' : ''} title="First page">⟪</button>
        <button type="button" class="ghost" data-nv-pg="prev" ${curPage <= 1 ? 'disabled' : ''} title="Previous page">‹</button>
        <span class="nv-page-info">Page ${fmtInt(curPage)} / ${fmtInt(totalPages)}</span>
        <button type="button" class="ghost" data-nv-pg="next" ${curPage >= totalPages ? 'disabled' : ''} title="Next page">›</button>
        <button type="button" class="ghost" data-nv-pg="last" ${curPage >= totalPages ? 'disabled' : ''} title="Last page">⟫</button>
        <select class="nv-page-size" aria-label="Rows per page">
          ${[50, 100, 200].map(n => `<option value="${n}"${ex.limit === n ? ' selected' : ''}>${n}/pg</option>`).join('')}
        </select>
      </div>
      ${wideCols ? `<div class="nv-page-group">
        <button type="button" class="ghost" data-nv-cpg="prev" ${tbl.colOffset <= 0 ? 'disabled' : ''}>‹ cols</button>
        <span class="nv-page-info">Cols ${fmtInt(colStart)}–${fmtInt(colEnd)} / ${fmtInt(tbl.totalCols)}</span>
        <button type="button" class="ghost" data-nv-cpg="next" ${colEnd >= tbl.totalCols ? 'disabled' : ''}>cols ›</button>
      </div>` : ''}`;
    body.appendChild(pager);

    pager.querySelector('[data-nv-pg="first"]')?.addEventListener('click', () => { ex.offset = 0; fetchInspected(st); });
    pager.querySelector('[data-nv-pg="prev"]')?.addEventListener('click', () => { ex.offset = Math.max(0, ex.offset - ex.limit); fetchInspected(st); });
    pager.querySelector('[data-nv-pg="next"]')?.addEventListener('click', () => { ex.offset = Math.min(Math.max(0, tbl.filteredRows - 1), ex.offset + ex.limit); fetchInspected(st); });
    pager.querySelector('[data-nv-pg="last"]')?.addEventListener('click', () => { ex.offset = Math.max(0, (totalPages - 1) * ex.limit); fetchInspected(st); });
    pager.querySelector('.nv-page-size')?.addEventListener('change', e => { ex.limit = Number(e.target.value) || 100; ex.offset = 0; fetchInspected(st); });
    pager.querySelector('[data-nv-cpg="prev"]')?.addEventListener('click', () => { ex.colOffset = Math.max(0, ex.colOffset - ex.colLimit); fetchInspected(st); });
    pager.querySelector('[data-nv-cpg="next"]')?.addEventListener('click', () => { ex.colOffset = Math.min(Math.max(0, tbl.totalCols - 1), ex.colOffset + ex.colLimit); fetchInspected(st); });
  }

  function renderColumnsTab(body, st, d, { isModal }) {
    const tbl = d.table;
    const childMap = new Map(((d.children && d.children.items) || []).map(c => [c.key, c.path]));
    const scroll = document.createElement('div');
    scroll.className = 'nv-table-scroll';
    const note = tbl.statsSampled ? '<div class="nv-note-inline">Summary stats computed on first 50,000 rows for speed.</div>' : '';
    const rows = (tbl.columns || []).map(c => {
      const path = childMap.get(c.name);
      return `<tr>
        <td>${path ? `<button type="button" class="nv-link-btn" data-nv-col-path="${esc(path)}">${esc(c.name)}</button>` : esc(c.name)}</td>
        <td class="nv-mono">${esc(c.dtype)}</td>
        <td class="nv-num">${c.nulls != null ? fmtInt(c.nulls) : '–'}</td>
        <td class="nv-num">${c.unique != null ? fmtInt(c.unique) : '–'}</td>
        <td class="nv-num">${c.min != null ? esc(c.min) : '–'}</td>
        <td class="nv-num">${c.mean != null ? esc(c.mean) : '–'}</td>
        <td class="nv-num">${c.max != null ? esc(c.max) : '–'}</td>
      </tr>`;
    }).join('');
    scroll.innerHTML = note + `<table class="nv-table">
      <thead><tr><th>Column</th><th>Type</th><th class="nv-num">Nulls</th><th class="nv-num">Unique</th><th class="nv-num">Min</th><th class="nv-num">Mean</th><th class="nv-num">Max</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
    body.appendChild(scroll);
    scroll.querySelectorAll('[data-nv-col-path]').forEach(b => {
      b.onclick = () => inspect(st, b.dataset.nvColPath, { full: isModal, open: !isModal, lang: d.lang });
    });
  }

  // ── Array / Tensor Viewer (Audio + Image/Heatmap + Data + Raw) ─────────

  function inspectMediaUrl(st, d, mode, extra = {}) {
    const ex = ensureState(st);
    const params = new URLSearchParams({
      doc: st.path,
      lang: d.lang || ex.lang || 'py',
      expr: d.expr,
      mode,
      v: String(ex.mediaNonce || 0),
    });
    for (const [k, v] of Object.entries(extra)) {
      if (v != null && v !== '' && v !== false) params.set(k, v === true ? '1' : String(v));
    }
    return '/api/doc/inspect/media?' + params.toString();
  }

  function renderArrayView(body, host, st, d, { isModal }) {
    const ex = ensureState(st);
    const arr = d.array;
    const stats = arr.stats || {};
    const chips = [
      `shape (${(arr.shape || []).join(', ')})`,
      arr.dtype,
      `${fmtInt(arr.size)} elements`,
      arr.device || null,
      arr.memory || null,
    ].filter(Boolean);

    const head = document.createElement('div');
    head.className = 'nv-stat-strip';
    head.innerHTML = chips.map(c => `<span class="nv-chip">${esc(c)}</span>`).join('');
    body.appendChild(head);

    const statPairs = [
      ['min', stats.min], ['max', stats.max], ['mean', stats.mean], ['std', stats.std],
      ['zeros', stats.zeros != null ? fmtInt(stats.zeros) : null],
      ['NaN', stats.nans > 0 ? fmtInt(stats.nans) : null],
      ['Inf', stats.infs > 0 ? fmtInt(stats.infs) : null],
    ].filter(([, v]) => v != null);
    if (statPairs.length) {
      const sbar = document.createElement('div');
      sbar.className = 'nv-stat-strip';
      sbar.innerHTML = statPairs.map(([k, v]) => `<span class="nv-stat${(k === 'NaN' || k === 'Inf') ? ' is-warn' : ''}"><b>${esc(k)}</b> ${esc(v)}</span>`).join('')
        + (stats.sampled ? '<span class="nv-stat-note">(sampled)</span>' : '');
      body.appendChild(sbar);
    }

    const canAudio = !!arr.audioCapable && (d.lang === 'py' || d.lang === 'r');
    const canImage = !!arr.imageCapable && (d.lang === 'py' || d.lang === 'r');
    const activeTab = ex.arrayTab
      || (canAudio && arr.audioSuggested ? 'audio'
        : canImage && arr.imageSuggested ? 'image'
          : 'data');

    if (canAudio || canImage) {
      const tabs = document.createElement('div');
      tabs.className = 'nv-tabs';
      const tabDefs = [];
      if (canAudio) tabDefs.push(['audio', 'Audio']);
      if (canImage) tabDefs.push(['image', arr.imageSuggested ? 'Image' : 'Heatmap']);
      tabDefs.push(['data', 'Data'], ['raw', 'Raw']);
      tabs.innerHTML = tabDefs.map(([id, label]) =>
        `<button type="button" class="nv-tab${activeTab === id ? ' on' : ''}" data-nv-atab="${id}">${label}</button>`
      ).join('') + (!isModal ? '<button type="button" class="nv-tab nv-tab-right" data-nv-open-full="1" title="Open in full viewer">⤢ Full</button>' : '');
      body.appendChild(tabs);
      tabs.querySelectorAll('[data-nv-atab]').forEach(b => {
        b.onclick = () => { ex.arrayTab = b.dataset.nvAtab; renderAll(st); };
      });
      tabs.querySelector('[data-nv-open-full]')?.addEventListener('click', () => openModal(st));
    }

    if (activeTab === 'raw') {
      const pre = document.createElement('pre');
      pre.className = 'nv-pre';
      pre.textContent = d.repr || '';
      body.appendChild(pre);
      return;
    }

    if (activeTab === 'audio' && canAudio) {
      const ctrl = document.createElement('div');
      ctrl.className = 'nv-array-bar';
      const sr = ex.audioSr || arr.suggestedSampleRate || 24000;
      const rates = AUDIO_RATES.includes(sr) ? AUDIO_RATES : [...AUDIO_RATES, sr].sort((a, b) => a - b);
      const url = inspectMediaUrl(st, d, 'audio', { sr, normalize: ex.audioNormalize });
      const dlUrl = inspectMediaUrl(st, d, 'audio', { sr, normalize: ex.audioNormalize, download: 1 });
      const durText = arr.audioFrames ? (arr.audioFrames / sr).toFixed(2) + 's' : '';
      ctrl.innerHTML = `<label class="nv-dim-ctrl">rate: <select class="nv-col-select" data-nv-sr="1" aria-label="Sample rate">${rates.map(r => `<option value="${r}"${r === sr ? ' selected' : ''}>${(r / 1000).toFixed(r % 1000 ? 2 : 0)} kHz</option>`).join('')}</select></label>
        <label class="nv-heat-toggle" style="margin-left:0"><input type="checkbox" data-nv-norm="1"${ex.audioNormalize ? ' checked' : ''}> normalize</label>
        ${durText ? `<span class="nv-table-stat">${esc(durText)}</span>` : ''}
        <a class="nv-dl-link" href="${esc(dlUrl)}" download="${esc(d.expr.replace(/[^A-Za-z0-9._-]+/g, '_'))}.wav">↓ .wav</a>`;
      body.appendChild(ctrl);

      ctrl.querySelector('[data-nv-sr]')?.addEventListener('change', e => {
        const nextSr = Number(e.target.value) || 24000;
        ex.audioSr = nextSr;
        ex.audioSrManual = true;
        try { localStorage.setItem(AUDIO_SR_KEY, String(nextSr)); } catch {}
        renderAll(st);
      });
      ctrl.querySelector('[data-nv-norm]')?.addEventListener('change', e => {
        ex.audioNormalize = e.target.checked;
        renderAll(st);
      });

      const box = document.createElement('div');
      box.className = 'nv-media-wrap nv-audio-wrap';
      body.appendChild(box);
      const msg = document.createElement('div');
      msg.className = 'nv-note';
      msg.textContent = 'Preparing waveform…';
      box.appendChild(msg);
      if (typeof mountAudioPlayer === 'function') {
        const player = mountAudioPlayer(box, {
          url,
          name: `${d.expr}.wav`,
          onReady: () => { msg.hidden = true; },
          onFail: err => { msg.hidden = false; msg.textContent = err || 'Could not play this array as audio.'; },
        });
        host._nvCleanups.push(() => player.dispose());
      } else {
        msg.hidden = true;
        const audio = document.createElement('audio');
        audio.controls = true;
        audio.src = url;
        audio.style.width = '100%';
        box.appendChild(audio);
        host._nvCleanups.push(() => { audio.pause(); audio.removeAttribute('src'); audio.load(); });
      }
      return;
    }

    if (activeTab === 'image' && canImage) {
      const sl = arr.slice || {};
      const leading = sl.leadingDims || [];
      const ctrl = document.createElement('div');
      ctrl.className = 'nv-array-bar';
      const steppers = !arr.imageSuggested ? leading.map((dimSize, dimIdx) => {
        const val = (sl.sliceIndices || [])[dimIdx] || 0;
        return `<label class="nv-dim-ctrl">dim ${dimIdx}: <input type="number" min="0" max="${Math.max(0, dimSize - 1)}" value="${val}" data-nv-idim="${dimIdx}"> / ${dimSize - 1}</label>`;
      }).join('') : '';
      const sliceParam = (ex.sliceIndices && ex.sliceIndices.length) ? ex.sliceIndices.join(',') : '';
      const url = inspectMediaUrl(st, d, 'image', { cmap: ex.imgCmap, transpose: ex.imgTranspose, slice: sliceParam });
      ctrl.innerHTML = `${steppers}
        ${!arr.imageSuggested ? `<label class="nv-dim-ctrl">cmap: <select class="nv-col-select" data-nv-cmap="1" aria-label="Colormap">
          ${[['viridis', 'Viridis'], ['magma', 'Magma'], ['gray', 'Gray'], ['rdbu', 'Diverging']].map(([k, lbl]) => `<option value="${k}"${ex.imgCmap === k ? ' selected' : ''}>${lbl}</option>`).join('')}
        </select></label>` : ''}
        <label class="nv-heat-toggle" style="margin-left:0"><input type="checkbox" data-nv-trans="1"${ex.imgTranspose ? ' checked' : ''}> transpose</label>`;
      body.appendChild(ctrl);

      ctrl.querySelectorAll('[data-nv-idim]').forEach(inp => {
        inp.onchange = () => {
          const idx = Number(inp.dataset.nvIdim);
          const next = [...(ex.sliceIndices || leading.map(() => 0))];
          next[idx] = Math.max(0, Math.min(Number(inp.max) || 0, Number(inp.value) || 0));
          ex.sliceIndices = next;
          renderAll(st);
        };
      });
      ctrl.querySelector('[data-nv-cmap]')?.addEventListener('change', e => { ex.imgCmap = e.target.value; renderAll(st); });
      ctrl.querySelector('[data-nv-trans]')?.addEventListener('change', e => { ex.imgTranspose = e.target.checked; renderAll(st); });

      const wrap = document.createElement('div');
      wrap.className = 'nv-image-wrap';
      wrap.innerHTML = `<div class="nv-note">Rendering image…</div><img class="nv-image nv-image-clickable" alt="${esc(d.expr)}" hidden>`;
      const noteEl = wrap.firstElementChild;
      const img = wrap.querySelector('img');
      img.onload = () => { noteEl.hidden = true; img.hidden = false; };
      img.onerror = () => { noteEl.hidden = false; noteEl.textContent = 'Could not render array as image.'; };
      img.onclick = () => { if (typeof openMediaLightbox === 'function') openMediaLightbox(url, d.expr); };
      img.src = url;
      body.appendChild(wrap);
      return;
    }

    const sl = arr.slice;
    if (!sl) {
      const pre = document.createElement('pre');
      pre.className = 'nv-pre';
      pre.textContent = d.repr || '';
      body.appendChild(pre);
      return;
    }

    // N-D slice steppers + heatmap toggle.
    const ctrl = document.createElement('div');
    ctrl.className = 'nv-array-bar';
    const leading = sl.leadingDims || [];
    const steppers = leading.map((dimSize, dimIdx) => {
      const val = (sl.sliceIndices || [])[dimIdx] || 0;
      return `<label class="nv-dim-ctrl">dim ${dimIdx}: <input type="number" min="0" max="${Math.max(0, dimSize - 1)}" value="${val}" data-nv-dim="${dimIdx}"> / ${dimSize - 1}</label>`;
    }).join('');
    ctrl.innerHTML = `<span class="nv-mono">${esc(sl.label || '')}</span>${steppers}
      <label class="nv-heat-toggle"><input type="checkbox"${ex.heatmap ? ' checked' : ''}> heat</label>
      ${!isModal && !canAudio && !canImage ? '<button type="button" class="ghost" data-nv-open-full="1">⤢ Full</button>' : ''}`;
    body.appendChild(ctrl);

    ctrl.querySelectorAll('[data-nv-dim]').forEach(inp => {
      inp.onchange = () => {
        const idx = Number(inp.dataset.nvDim);
        const next = [...(ex.sliceIndices || leading.map(() => 0))];
        next[idx] = Math.max(0, Math.min(Number(inp.max) || 0, Number(inp.value) || 0));
        ex.sliceIndices = next;
        fetchInspected(st);
      };
    });
    ctrl.querySelector('.nv-heat-toggle input')?.addEventListener('change', e => {
      ex.heatmap = e.target.checked;
      renderAll(st);
    });
    ctrl.querySelector('[data-nv-open-full]')?.addEventListener('click', () => openModal(st));

    // Compute min/max of visible slice for subtle heatmap shading.
    let sMin = Infinity, sMax = -Infinity;
    if (ex.heatmap) {
      for (const row of sl.rows || []) {
        for (const v of row) {
          const n = Number(v);
          if (Number.isFinite(n)) { if (n < sMin) sMin = n; if (n > sMax) sMax = n; }
        }
      }
    }
    const span = sMax > sMin ? sMax - sMin : 0;

    const scroll = document.createElement('div');
    scroll.className = 'nv-table-scroll';
    const nCols = (sl.rows && sl.rows[0]) ? sl.rows[0].length : 0;
    const ths = Array.from({ length: nCols }, (_, j) => `<th scope="col" class="nv-num">${sl.colStart + j}</th>`).join('');
    const trs = (sl.rows || []).map((row, i) => {
      const tds = row.map(v => {
        let style = '';
        if (ex.heatmap && span > 0) {
          const n = Number(v);
          if (Number.isFinite(n)) {
            const pct = Math.round(((n - sMin) / span) * 28);
            style = ` style="--heat:${pct}%"`;
          }
        }
        return `<td class="nv-num${ex.heatmap ? ' nv-heat' : ''}"${style}>${esc(v)}</td>`;
      }).join('');
      return `<tr><th scope="row" class="nv-rn">${sl.rowStart + i}</th>${tds}</tr>`;
    }).join('');
    scroll.innerHTML = `<table class="nv-table nv-array-table"><thead><tr><th class="nv-rn">#</th>${ths}</tr></thead><tbody>${trs}</tbody></table>`;
    body.appendChild(scroll);

    // Row/column slice paging for large matrices.
    if (sl.totalRows > (sl.rows || []).length || sl.totalCols > nCols) {
      const pager = document.createElement('div');
      pager.className = 'nv-pager';
      pager.innerHTML = `
        <div class="nv-page-group">
          <button type="button" class="ghost" data-nv-ar="prev" ${sl.rowStart <= 0 ? 'disabled' : ''}>‹ rows</button>
          <span class="nv-page-info">Rows ${sl.rowStart}–${sl.rowStart + (sl.rows || []).length - 1} / ${fmtInt(sl.totalRows)}</span>
          <button type="button" class="ghost" data-nv-ar="next" ${sl.rowStart + (sl.rows || []).length >= sl.totalRows ? 'disabled' : ''}>rows ›</button>
        </div>
        ${sl.totalCols > nCols ? `<div class="nv-page-group">
          <button type="button" class="ghost" data-nv-ac="prev" ${sl.colStart <= 0 ? 'disabled' : ''}>‹ cols</button>
          <span class="nv-page-info">Cols ${sl.colStart}–${sl.colStart + nCols - 1} / ${fmtInt(sl.totalCols)}</span>
          <button type="button" class="ghost" data-nv-ac="next" ${sl.colStart + nCols >= sl.totalCols ? 'disabled' : ''}>cols ›</button>
        </div>` : ''}`;
      body.appendChild(pager);
      pager.querySelector('[data-nv-ar="prev"]')?.addEventListener('click', () => { ex.offset = Math.max(0, ex.offset - 50); fetchInspected(st); });
      pager.querySelector('[data-nv-ar="next"]')?.addEventListener('click', () => { ex.offset += 50; fetchInspected(st); });
      pager.querySelector('[data-nv-ac="prev"]')?.addEventListener('click', () => { ex.colOffset = Math.max(0, ex.colOffset - 25); fetchInspected(st); });
      pager.querySelector('[data-nv-ac="next"]')?.addEventListener('click', () => { ex.colOffset += 25; fetchInspected(st); });
    }
  }

  // ── Lazy Hierarchical Tree Explorer ───────────────────────

  function renderTreeView(body, st, d, { isModal }) {
    const ex = ensureState(st);
    const ch = d.children || { total: 0, offset: 0, limit: 50, items: [] };

    const bar = document.createElement('div');
    bar.className = 'nv-table-bar';
    bar.innerHTML = `<input type="search" class="nv-table-filter" value="${esc(ex.filter)}" placeholder="filter keys / attributes…" aria-label="Filter items" spellcheck="false">
      <span class="nv-table-stat">${fmtInt(ch.items.length)} of ${fmtInt(ch.total)}</span>`;
    body.appendChild(bar);
    const inp = bar.querySelector('.nv-table-filter');
    let tmr = 0;
    inp.oninput = () => { clearTimeout(tmr); tmr = setTimeout(() => { ex.filter = inp.value; ex.offset = 0; fetchInspected(st); }, 220); };

    const treeWrap = document.createElement('div');
    treeWrap.className = 'nv-tree';
    body.appendChild(treeWrap);

    function appendItems(parentEl, items, depth) {
      for (const item of items) {
        const row = document.createElement('div');
        row.className = 'nv-tree-row';
        row.style.setProperty('--depth', String(depth));
        const nodeState = item.path ? ex.expanded.get(item.path) : null;
        const isOpen = !!(nodeState && nodeState.open);
        const canExpand = !!(item.expandable && item.path);
        const isDeepKind = item.kind === 'table' || item.kind === 'array' || item.kind === 'image';

        row.innerHTML = `
          ${canExpand
            ? `<button type="button" class="nv-tree-twisty" aria-expanded="${isOpen}" title="${isOpen ? 'Collapse' : 'Expand'}">${isOpen ? '▾' : '▸'}</button>`
            : '<span class="nv-tree-spacer"></span>'}
          <button type="button" class="nv-tree-main"${item.path ? '' : ' disabled'} title="${item.path ? 'Open ' + esc(item.path) : ''}">
            <span class="nv-tree-key">${esc(item.key)}</span>
            <span class="nv-tree-type">${esc(item.type)}</span>
            <span class="nv-tree-prev">${esc(item.preview)}</span>
          </button>
          ${item.path && isDeepKind ? `<button type="button" class="ghost nv-tree-open" title="Open ${esc(item.path)} in full viewer">⤢</button>` : ''}`;
        parentEl.appendChild(row);

        const twisty = row.querySelector('.nv-tree-twisty');
        if (twisty) {
          twisty.onclick = async e => {
            e.stopPropagation();
            let ns = ex.expanded.get(item.path);
            if (ns && ns.open) { ns.open = false; renderAll(st); return; }
            if (!ns) { ns = { open: true, loading: true, data: null, error: null }; ex.expanded.set(item.path, ns); }
            else ns.open = true;
            if (!ns.data) {
              ns.loading = true;
              renderAll(st);
              try {
                const sub = await apiInspect(st, { expr: item.path, lang: d.lang, limit: 50 });
                ns.loading = false;
                if (sub && sub.found) ns.data = sub;
                else ns.error = (sub && sub.error) || 'Could not inspect';
              } catch {
                ns.loading = false;
                ns.error = 'Network failure';
              }
            }
            renderAll(st);
          };
        }

        const mainBtn = row.querySelector('.nv-tree-main');
        if (mainBtn && item.path) {
          mainBtn.onclick = () => inspect(st, item.path, { full: isModal, open: !isModal, lang: d.lang });
        }
        row.querySelector('.nv-tree-open')?.addEventListener('click', e => {
          e.stopPropagation();
          inspect(st, item.path, { full: true, open: true, lang: d.lang });
        });

        if (isOpen && nodeState) {
          const childBox = document.createElement('div');
          childBox.className = 'nv-tree-children';
          parentEl.appendChild(childBox);
          if (nodeState.loading) {
            childBox.innerHTML = `<div class="nv-tree-note" style="--depth:${depth + 1}">Loading…</div>`;
          } else if (nodeState.error) {
            childBox.innerHTML = `<div class="nv-tree-note" style="--depth:${depth + 1}">${esc(nodeState.error)}</div>`;
          } else if (nodeState.data?.children?.items?.length) {
            appendItems(childBox, nodeState.data.children.items, depth + 1);
            if (nodeState.data.children.total > nodeState.data.children.items.length) {
              const moreBtn = document.createElement('button');
              moreBtn.type = 'button';
              moreBtn.className = 'nv-tree-more';
              moreBtn.style.setProperty('--depth', String(depth + 1));
              moreBtn.textContent = `Open all ${fmtInt(nodeState.data.children.total)} items →`;
              moreBtn.onclick = () => inspect(st, item.path, { full: isModal, open: !isModal, lang: d.lang });
              childBox.appendChild(moreBtn);
            }
          } else if (nodeState.data) {
            const pre = document.createElement('pre');
            pre.className = 'nv-tree-leaf';
            pre.style.setProperty('--depth', String(depth + 1));
            pre.textContent = nodeState.data.summary || nodeState.data.repr || '';
            childBox.appendChild(pre);
          }
        }
      }
    }

    if (ch.items.length) appendItems(treeWrap, ch.items, 0);
    else treeWrap.innerHTML = '<div class="nv-note">Empty.</div>';

    if (ch.total > ch.offset + ch.items.length || ch.offset > 0) {
      const pager = document.createElement('div');
      pager.className = 'nv-pager';
      pager.innerHTML = `<div class="nv-page-group">
        <button type="button" class="ghost" data-nv-tp="prev" ${ch.offset <= 0 ? 'disabled' : ''}>‹ Prev</button>
        <span class="nv-page-info">${fmtInt(ch.offset + 1)}–${fmtInt(ch.offset + ch.items.length)} / ${fmtInt(ch.total)}</span>
        <button type="button" class="ghost" data-nv-tp="next" ${ch.offset + ch.items.length >= ch.total ? 'disabled' : ''}>Next ›</button>
      </div>`;
      body.appendChild(pager);
      pager.querySelector('[data-nv-tp="prev"]')?.addEventListener('click', () => { ex.offset = Math.max(0, ex.offset - ex.limit); fetchInspected(st); });
      pager.querySelector('[data-nv-tp="next"]')?.addEventListener('click', () => { ex.offset += ex.limit; fetchInspected(st); });
    }

    appendMetaDetails(body, d);
  }

  // ── Image / Text / Scalar / Callable Views ────────────────

  function renderImageView(body, d) {
    const img = d.image;
    const wrap = document.createElement('div');
    wrap.className = 'nv-image-wrap';
    wrap.innerHTML = `<img src="${esc(img.dataUrl)}" alt="${esc(d.expr)}" class="nv-image nv-image-clickable">
      <div class="nv-image-meta">${fmtInt(img.width)} × ${fmtInt(img.height)} px · ${esc(img.mode || '')} ${esc(img.format || '')}</div>`;
    wrap.querySelector('img').onclick = () => {
      if (typeof openMediaLightbox === 'function') openMediaLightbox(img.dataUrl, d.expr);
    };
    body.appendChild(wrap);
  }

  function renderFileView(body, host, st, file) {
    const url = '/api/file/media?path=' + encodeURIComponent(file.path);
    const bar = document.createElement('div');
    bar.className = 'nv-array-bar';
    bar.innerHTML = `<span class="nv-mono nv-file-rel" title="${esc(file.path)}">${esc(file.name || file.path)}</span>
      ${file.sizeText ? `<span class="nv-table-stat">${esc(file.sizeText)}</span>` : ''}
      <button type="button" class="ghost" data-nv-open-file="1" title="Open file in Chattering">Open file</button>`;
    bar.querySelector('[data-nv-open-file]').onclick = () => {
      if (typeof openLiveFile === 'function') openLiveFile(file.path);
    };
    body.appendChild(bar);

    if (file.mediaKind === 'audio') {
      const box = document.createElement('div');
      box.className = 'nv-media-wrap nv-audio-wrap';
      body.appendChild(box);
      const msg = document.createElement('div');
      msg.className = 'nv-note';
      msg.textContent = 'Loading audio…';
      box.appendChild(msg);
      if (typeof mountAudioPlayer === 'function') {
        const player = mountAudioPlayer(box, {
          url,
          name: file.name || 'Audio',
          size: file.size || null,
          place: { path: file.path },
          onReady: () => { msg.hidden = true; },
          onFail: err => { msg.hidden = false; msg.textContent = err || 'Could not load audio.'; },
        });
        host._nvCleanups.push(() => player.dispose());
      } else {
        msg.hidden = true;
        const audio = document.createElement('audio');
        audio.controls = true;
        audio.src = url;
        audio.style.width = '100%';
        box.appendChild(audio);
        host._nvCleanups.push(() => { audio.pause(); audio.removeAttribute('src'); audio.load(); });
      }
      return;
    }

    if (file.mediaKind === 'image') {
      const wrap = document.createElement('div');
      wrap.className = 'nv-image-wrap';
      wrap.innerHTML = `<img src="${esc(url)}" alt="${esc(file.name || '')}" class="nv-image nv-image-clickable">`;
      wrap.querySelector('img').onclick = () => {
        if (typeof openMediaLightbox === 'function') openMediaLightbox(url, file.path);
      };
      body.appendChild(wrap);
      return;
    }

    if (file.mediaKind === 'video') {
      const wrap = document.createElement('div');
      wrap.className = 'nv-media-wrap';
      const video = document.createElement('video');
      video.className = 'nv-video';
      video.controls = true;
      video.playsInline = true;
      video.preload = 'metadata';
      video.src = url;
      wrap.appendChild(video);
      body.appendChild(wrap);
      host._nvCleanups.push(() => { video.pause(); video.removeAttribute('src'); video.load(); });
      return;
    }

    const note = document.createElement('div');
    note.className = 'nv-note';
    note.textContent = file.path;
    body.appendChild(note);
  }

  function renderJsonTree(value, depth = 0) {
    if (value === null || typeof value !== 'object') {
      const span = document.createElement('span');
      span.className = 'nv-json-prim nv-json-' + (value === null ? 'null' : typeof value);
      span.textContent = JSON.stringify(value);
      return span;
    }
    const isArr = Array.isArray(value);
    const entries = isArr ? value.map((v, i) => [String(i), v]) : Object.entries(value);
    const det = document.createElement('details');
    det.className = 'nv-json-node';
    if (depth < 2) det.open = true;
    const sum = document.createElement('summary');
    sum.textContent = isArr ? `[${entries.length}]` : `{${entries.length}}`;
    det.appendChild(sum);
    const box = document.createElement('div');
    box.className = 'nv-json-children';
    for (const [k, v] of entries.slice(0, 200)) {
      const line = document.createElement('div');
      line.className = 'nv-json-row';
      const keySpan = document.createElement('span');
      keySpan.className = 'nv-json-key';
      keySpan.textContent = isArr ? `[${k}]: ` : `${k}: `;
      line.append(keySpan, renderJsonTree(v, depth + 1));
      box.appendChild(line);
    }
    if (entries.length > 200) {
      const more = document.createElement('div');
      more.className = 'nv-note-inline';
      more.textContent = `… ${fmtInt(entries.length - 200)} more items`;
      box.appendChild(more);
    }
    det.appendChild(box);
    return det;
  }

  function renderTextView(body, st, d) {
    const ex = ensureState(st);
    const t = d.text;
    const bar = document.createElement('div');
    bar.className = 'nv-table-bar';
    bar.innerHTML = `<span class="nv-table-stat">${fmtInt(t.length)} chars · ${fmtInt(t.lines)} lines${t.truncated ? ' (first 32 KB shown)' : ''}</span>
      ${t.isJson ? `<button type="button" class="ghost" data-nv-json-toggle="1">${ex.jsonRaw ? 'JSON tree' : 'Raw text'}</button>` : ''}
      <button type="button" class="ghost" data-nv-copy-val="1">copy</button>`;
    body.appendChild(bar);
    bar.querySelector('[data-nv-copy-val]')?.addEventListener('click', () => copyText(t.value, 'copied text'));
    bar.querySelector('[data-nv-json-toggle]')?.addEventListener('click', () => { ex.jsonRaw = !ex.jsonRaw; renderAll(st); });

    if (t.isJson && !ex.jsonRaw) {
      try {
        const parsed = JSON.parse(t.value);
        const box = document.createElement('div');
        box.className = 'nv-json-root';
        box.appendChild(renderJsonTree(parsed, 0));
        body.appendChild(box);
        return;
      } catch {}
    }
    const pre = document.createElement('pre');
    pre.className = 'nv-pre';
    pre.textContent = t.value;
    body.appendChild(pre);
  }

  function renderScalarOrCallableView(body, d) {
    if (d.signature) {
      const sig = document.createElement('div');
      sig.className = 'nv-sig';
      sig.textContent = d.expr + d.signature;
      body.appendChild(sig);
    }
    if (d.repr) {
      const bar = document.createElement('div');
      bar.className = 'nv-table-bar';
      bar.innerHTML = '<span class="nv-table-stat">Value</span><button type="button" class="ghost" data-nv-copy-val="1">copy</button>';
      bar.querySelector('[data-nv-copy-val]').onclick = () => copyText(d.repr, 'copied value');
      body.appendChild(bar);
      const pre = document.createElement('pre');
      pre.className = 'nv-pre';
      pre.textContent = d.repr;
      body.appendChild(pre);
    }
    appendMetaDetails(body, d);
  }

  function appendMetaDetails(body, d) {
    if (d.source) {
      const src = document.createElement('div');
      src.className = 'nv-source';
      const m = String(d.source).match(/^(.*?)(?::(\d+))?$/);
      const filePath = m ? m[1] : d.source;
      const lineNum = m && m[2] ? Number(m[2]) : null;
      src.innerHTML = `<span>Defined in </span><button type="button" class="nv-link-btn">${esc(d.source)}</button>`;
      src.querySelector('button').onclick = () => {
        if (typeof openLiveFile === 'function' && filePath && filePath.startsWith('/')) {
          openLiveFile(filePath, { line: lineNum || undefined });
        } else {
          copyText(d.source, 'copied source path');
        }
      };
      body.appendChild(src);
    }
    if (d.doc) {
      const det = document.createElement('details');
      det.className = 'nv-details';
      if (d.kind === 'callable') det.open = true;
      det.innerHTML = `<summary>Documentation</summary><pre class="nv-pre">${esc(d.doc)}</pre>`;
      body.appendChild(det);
    }
    if (Array.isArray(d.methods) && d.methods.length) {
      const det = document.createElement('details');
      det.className = 'nv-details';
      det.innerHTML = `<summary>Methods (${d.methods.length})</summary><div class="nv-methods">${d.methods.map(m => `<code>${esc(m)}</code>`).join(' ')}</div>`;
      body.appendChild(det);
    }
  }

  // ── Rich Hover Preview Tooltip for Code Cells ─────────────

  function buildHoverDom(expr, lookText, { onExplore, onExploreFull } = {}) {
    const raw = String(lookText || '').trim();
    if (!raw || raw.endsWith(': not found')) return null;
    const lines = raw.split('\n');
    const first = lines[0] || '';
    const previewLines = lines.slice(1).filter(l => l.trim()).slice(0, 6);
    const dom = document.createElement('div');
    dom.className = 'nv-hover';
    dom.innerHTML = `
      <div class="nv-hover-head">
        <code class="nv-hover-title">${esc(first)}</code>
        <span class="nv-hover-btns">
          <button type="button" class="nv-hover-btn" data-nv-h="explore" title="Open in Variable Explorer">Explore ↗</button>
          <button type="button" class="nv-hover-btn" data-nv-h="full" title="Open in full-size viewer">⤢</button>
        </span>
      </div>
      ${previewLines.length ? `<pre class="nv-hover-body">${esc(previewLines.join('\n'))}</pre>` : ''}
      <div class="nv-hover-hint">Alt+Click or Ctrl+Click to explore</div>`;
    dom.addEventListener('mousedown', e => e.stopPropagation());
    dom.querySelector('[data-nv-h="explore"]')?.addEventListener('click', e => {
      e.preventDefault(); e.stopPropagation();
      if (onExplore) onExplore(expr);
    });
    dom.querySelector('[data-nv-h="full"]')?.addEventListener('click', e => {
      e.preventDefault(); e.stopPropagation();
      if (onExploreFull) onExploreFull(expr);
    });
    return dom;
  }

  const api = {
    toggleDrawer,
    refresh,
    renderOverview,
    inspect,
    inspectFile,
    backToOverview,
    openModal,
    closeModal,
    isInspectClickOn,
    setInspectClickMode,
    buildHoverDom,
    parseBreadcrumbs,
  };
  if (typeof window !== 'undefined') window.NotebookExplorer = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
