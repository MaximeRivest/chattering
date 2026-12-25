// ONE Reusable ComposerController for Chattering v2 — harmonized with
// Chattering's quiet `design/43` conversation composer:
//   - Floating rounded surface (`--surface-1`, `--r-composer`)
//   - Left: `+` options menu (Context, Attach, Prompt mode, Tree, Files, Compact, Own screen) + monochrome Mic
//   - Center: quiet live usage/token meter
//   - Right: quiet borderless Access · Thinking · Model chips + primary Send
//
// Mounted identically in:
//   1. Main chat dock
//   2. Floating Ctrl+K File Ask modal (with `Current chat` vs `New chat` toggle)
//
// Never tears down the textarea when catalogs or run state update.

import { api, findMatchingModel } from './state.js';
import { esc } from './markdown.js';
import { fmtTokens, fmtDelta, inferClientContextWindow, parseClientUsage } from './usage.js';

const EFFORT_ORDER = ['quick', 'normal', 'deep', 'max'];
const EFFORT_LABELS = { quick: 'Quick (low)', normal: 'Normal (medium)', deep: 'Deep (high)', max: 'Max' };
const EFFORT_SHORT = { quick: 'low', normal: 'medium', deep: 'high', max: 'max' };

// Large text pastes turn into a quiet clickable chip above the textarea so the
// user can still write/edit their instruction cleanly (one click or Ctrl+Z
// moves the pasted text right back into the textarea).
const PASTE_CHIP_CHARS = 1500;
const PASTE_CHIP_LINES = 30;
const MAX_IMAGES = 8;
const MAX_IMAGE_FILE_BYTES = 48 * 1024 * 1024;
const IMAGE_MAX_EDGE = 1600;
const IMAGE_JPEG_QUALITY = 0.82;

function isTouchKeyboardDevice() {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(pointer: coarse)').matches;
}

function isEinkDevice() {
  if (typeof document === 'undefined') return false;
  const r = document.documentElement;
  return r.dataset.theme === 'eink' || r.dataset.themeMode === 'binary';
}

function looksLikeImageFile(file) {
  if (!file) return false;
  if (file.type && String(file.type).toLowerCase().startsWith('image/')) return true;
  if (!file.type && file.name && /\.(png|jpe?g|gif|webp|avif|bmp|heic|heif)$/i.test(file.name)) return true;
  return false;
}

function compressImageFile(file) {
  return new Promise((resolve, reject) => {
    if (!file) return reject(new Error('No image file.'));
    if (file.size > MAX_IMAGE_FILE_BYTES) {
      return reject(new Error('That image is over 48 MB — too large to attach from a browser.'));
    }
    const readRaw = () => {
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result || '');
        const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
        if (!m) return reject(new Error('Could not read image data.'));
        resolve({
          mimeType: m[1] || file.type || 'image/png',
          data: m[2],
          label: file.name || 'Pasted image',
          preview: dataUrl,
        });
      };
      reader.onerror = () => reject(new Error('Could not read that image file.'));
      reader.readAsDataURL(file);
    };
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' || typeof Image === 'undefined') {
      return readRaw();
    }
    const url = URL.createObjectURL(file);
    const im = new Image();
    im.onload = () => {
      try {
        let w = im.naturalWidth || im.width;
        let h = im.naturalHeight || im.height;
        if (!w || !h) {
          URL.revokeObjectURL(url);
          return readRaw();
        }
        const scaled = w > IMAGE_MAX_EDGE || h > IMAGE_MAX_EDGE;
        if (scaled) {
          const s = IMAGE_MAX_EDGE / Math.max(w, h);
          w = Math.max(1, Math.round(w * s));
          h = Math.max(1, Math.round(h * s));
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext && canvas.getContext('2d');
        if (!ctx) {
          URL.revokeObjectURL(url);
          return readRaw();
        }
        ctx.drawImage(im, 0, 0, w, h);
        URL.revokeObjectURL(url);
        const keepPng = !scaled && file.type === 'image/png' && file.size <= 512 * 1024;
        const dataUrl = keepPng
          ? canvas.toDataURL('image/png')
          : canvas.toDataURL('image/jpeg', IMAGE_JPEG_QUALITY);
        const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
        if (!m) return reject(new Error('Bad image data.'));
        resolve({
          mimeType: m[1],
          data: m[2],
          label: file.name || 'Pasted image',
          preview: dataUrl,
        });
      } catch (err) {
        try { URL.revokeObjectURL(url); } catch {}
        reject(err);
      }
    };
    im.onerror = () => {
      try { URL.revokeObjectURL(url); } catch {}
      const name = file && file.name ? ` (${file.name})` : '';
      reject(new Error(`This browser could not decode that image${name}. HEIC photos and very large photos need the Chattering app, or a JPEG/PNG copy.`));
    };
    im.src = url;
  });
}

function countTextLines(text) {
  if (!text) return 0;
  let n = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

function fmtPasteSize(chars) {
  if (chars >= 1024 * 1024) return (chars / (1024 * 1024)).toFixed(1).replace(/\.0$/, '') + ' MB';
  if (chars >= 1024) return (chars / 1024).toFixed(chars >= 10 * 1024 ? 0 : 1).replace(/\.0$/, '') + ' KB';
  return `${chars} chars`;
}

function makePastedPart(rawText) {
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  const lines = countTextLines(text);
  const chars = text.length;
  const firstLine = (text.split('\n').find(l => l.trim()) || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  return {
    id: 'paste_' + Math.random().toString(36).slice(2, 9),
    kind: 'pasted',
    label: `Pasted · ${lines.toLocaleString()} lines (${fmtPasteSize(chars)})`,
    preview: firstLine,
    lines,
    chars,
    text,
  };
}

const ACCESS_META = {
  look: { short: 'look', label: 'Just look', desc: 'Read-only — cannot edit files or change disk' },
  ask: { short: 'ask', label: 'Ask me first', desc: 'Approve commands and edits in chat' },
  full: { short: 'full', label: 'Full access', desc: 'Can edit files and run commands directly' },
};

const SNIP_STOP_RE = /\$\{[^}]*\}|\$(?:\d+|@|ARGUMENTS)(?![\w])/g;

// The trigger token under the caret: `;;rem` → { start, end, query: 'rem' }.
// Only at a word start, so `a;;b` inside code stays plain text.
export function snipQueryAt(value, selectionStart, selectionEnd, trigger = ';;') {
  if (selectionStart !== selectionEnd) return null;
  const trig = String(trigger || ';;').trim() || ';;';
  const before = String(value || '').slice(0, selectionStart);
  const at = before.lastIndexOf(trig);
  if (at < 0) return null;
  const prev = at > 0 ? before[at - 1] : '';
  if (prev && !/[\s(\["'«—-]/.test(prev)) return null;
  const query = before.slice(at + trig.length);
  if (/[\s\n]/.test(query)) return null;
  return { start: at, end: selectionStart, query };
}

// Same ranking order as snippets.js: exact, prefix, substring, description,
// then subsequence; ties break by use count, lastUsed, and name.
export function rankSnippets(items, query) {
  const q = String(query || '').trim().toLowerCase();
  const sub = (hay, needle) => {
    let i = 0;
    for (const ch of hay) if (ch === needle[i]) { i++; if (i === needle.length) return true; }
    return false;
  };
  const scored = [];
  for (const s of items || []) {
    const name = String(s.name || '').toLowerCase();
    const desc = String(s.description || '').toLowerCase();
    let score;
    if (!q) score = 3;
    else if (name === q) score = 6;
    else if (name.startsWith(q)) score = 5;
    else if (name.includes(q)) score = 4;
    else if (desc.includes(q)) score = 2;
    else if (sub(name, q)) score = 1;
    else continue;
    scored.push({ s, score });
  }
  scored.sort((a, b) =>
    b.score - a.score
    || (b.s.uses || 0) - (a.s.uses || 0)
    || (b.s.lastUsed || 0) - (a.s.lastUsed || 0)
    || String(a.s.name || '').localeCompare(String(b.s.name || ''))
  );
  return scored.map(x => x.s);
}

export function findNextSnipStop(value, from = 0, to = null) {
  const str = String(value || '');
  const scan = (lo, hi) => {
    SNIP_STOP_RE.lastIndex = 0;
    const m = SNIP_STOP_RE.exec(str.slice(lo, hi));
    SNIP_STOP_RE.lastIndex = 0;
    return m ? [lo + m.index, lo + m.index + m[0].length] : null;
  };
  return scan(from, typeof to === 'number' ? to : str.length) || scan(0, str.length);
}

export function formatTargetLabel(store, t) {
  const conn = (store.agents || []).find(c => c.agentId === t.agentId && (c.account || 'default') === (t.accountId || 'default'));
  const prefix = conn && conn.account && conn.account !== 'default' ? `${conn.accountLabel} · ` : '';
  const fullId = String(t.modelId || '');
  const slash = fullId.indexOf('/');
  const provider = slash > 0 ? fullId.slice(0, slash) : '';
  const rawName = t.modelLabel || fullId;
  const shortName = rawName.includes('/') ? rawName.slice(rawName.indexOf('/') + 1) : rawName;
  let disambig = '';
  if (provider) {
    const sameNameCount = conn && Array.isArray(conn.models)
      ? conn.models.filter(m => m && (m.modelId === shortName || m.label === shortName)).length
      : 0;
    // Show provider when multiple providers expose the same bare model name (e.g. Pi's
    // `anthropic/claude-opus-5-5` vs `claude-code-urlscan/claude-opus-5-5`), or while
    // the catalog hasn't loaded yet so a provider-qualified id stays transparent.
    if (sameNameCount > 1 || !conn || !Array.isArray(conn.models) || !conn.models.length) {
      disambig = ` · ${provider}`;
    }
  }
  return {
    chipText: prefix + shortName + disambig,
    titleText: `${conn ? conn.accountLabel : t.agentId} · ${fullId || rawName}`,
  };
}

export class ComposerController {
  constructor(hostEl, store, {
    compact = false,
    onInspectPart = null,
    onInspectImage = null,
    onFocusChange = null,
    onToast = null,
    onSubmitted = null,
    onOpenContext = null,
    onInspectContext = null,
    onOpenLiveTerminal = null,
    onOpenTree = null,
    onOpenFiles = null,
    onOpenDiff = null,
    wireSpeech = null,
    getSnippetTrigger = null,
    onOpenSnippetForm = null,
    initialParts = [],
    allowDestinationToggle = false,
    hasLiveStrip = false,
  } = {}) {
    this.hostEl = hostEl;
    this.store = store;
    this.compact = compact;
    this.hasLiveStrip = !!hasLiveStrip;
    this.onInspectPart = onInspectPart;
    this.onInspectImage = onInspectImage;
    this.onFocusChange = onFocusChange;
    this.onToast = onToast || (() => {});
    this.onSubmitted = onSubmitted || (() => {});
    this.onOpenContext = onOpenContext;
    this.onInspectContext = onInspectContext;
    this.onOpenLiveTerminal = onOpenLiveTerminal;
    this.onOpenTree = onOpenTree;
    this.onOpenFiles = onOpenFiles;
    this.onOpenDiff = onOpenDiff;
    this.wireSpeech = wireSpeech;
    this.getSnippetTrigger = typeof getSnippetTrigger === 'function' ? getSnippetTrigger : null;
    this.onOpenSnippetForm = typeof onOpenSnippetForm === 'function' ? onOpenSnippetForm : null;
    this.allowDestinationToggle = allowDestinationToggle;

    this.parts = [...initialParts]; // { id, kind, label, text, path?, startLine?, endLine? }
    this.images = [];               // { id, label, mimeType, data, preview }
    this.branchParentId = null;     // when editing or branching from an earlier node
    this.branchBannerText = '';
    this.askDestMode = store.activeConvId ? 'current' : 'new'; // for compact Ctrl+K modal
    this.openPop = null;            // null | 'picker' | 'effort' | 'access'
    this.pickerFilter = '';
    this.mentionOpen = false;
    this.mentionItems = [];
    this.mentionRange = null;
    this.snippetOpen = false;
    this.snippetDetached = false;
    this.snippetItems = [];
    this.snippetSel = 0;
    this.snippetRange = null;
    this.snippetQuery = '';
    this.snippetStops = false;
    this._snipCache = null;
    this._snipReqSeq = 0;
    this._serverTrigger = ';;';
    this.submitting = false;

    this._renderShell();
    this._bindEvents();
    this.sync();
    // In standalone mode (no v1Bridge trigger getter), warm-read the configured
    // snippet trigger once so custom triggers work on the very first keystroke.
    if (!this.getSnippetTrigger) {
      this._loadSnippets().catch(() => {});
    }
  }

  _renderShell() {
    this.hostEl.innerHTML = `
      <div class="composer-box" data-composer-box>
        ${this.allowDestinationToggle ? `
          <div class="composer-banner" data-ask-dest-bar>
            <span>Send to:</span>
            <div class="segmented" data-ask-dest-seg>
              <button type="button" data-dest="current" ${!this.store.activeConvId ? 'disabled' : ''}>Current chat</button>
              <button type="button" data-dest="new">New chat</button>
            </div>
          </div>
        ` : ''}
        <div class="composer-banner" data-branch-banner hidden>
          <span data-branch-text></span>
          <button type="button" class="text-btn" data-clear-branch>Cancel</button>
        </div>
        <div class="composer-chips" data-chips></div>
        <textarea class="composer-textarea" data-input rows="${this.compact ? 3 : 1}"
          placeholder="say the word…" title="Write a message (@ to attach a file, ;; for snippets, paste an image, Shift+Tab for thinking)"></textarea>
        <div class="composer-controls">
          <div class="compose-left">
            <details class="v2-compose-tools" data-tools-details>
              <summary aria-label="Attachments and conversation options" title="Attachments and conversation options">+</summary>
              <div class="v2-tools-menu">
                <div class="v2-tools-mode-row" data-mode-wrap hidden>
                  <span>Mode</span>
                  <select class="v2-tools-select" data-mode-select aria-label="Prompt mode"></select>
                </div>
                <button type="button" data-ctx-btn hidden title="Inspect and attach background knowledge">Context</button>
                <button type="button" data-tools-inspect-ctx hidden title="Open Trace Studio: sections, context growth, and exact provider wire payload (Shift+X)">Trace &amp; wire inspector</button>
                <button type="button" data-attach-btn title="Attach an image">Attach image</button>
                <button type="button" data-tools-snippets title="Insert a saved snippet (;; or Alt+;)">Snippets</button>
                <button type="button" data-tools-tree hidden title="Open the conversation tree (Shift+T)">Conversation tree</button>
                <button type="button" data-tools-files hidden title="Browse workspace files beside chat (Ctrl+B)">Workspace files</button>
                <button type="button" data-tools-diff hidden title="Inspect git changes">Git diff</button>
                <button type="button" data-tools-compact hidden title="Summarize older messages (/compact)">Compact conversation</button>
                <button type="button" data-tools-live-term hidden title="Open this agent’s interactive screen inside Chattering">Continue in agent’s own screen</button>
              </div>
            </details>
            <input type="file" accept="image/*" multiple hidden data-file-input />
            <button type="button" class="agent-mic v2-mic-btn" data-mic-btn hidden title="Start / stop dictation" aria-label="Start dictation" aria-pressed="false">
              <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="3" width="8" height="12" rx="4"></rect><path d="M5 11v1a7 7 0 0 0 14 0v-1M12 19v3M8 22h8"></path></svg>
            </button>
            <button type="button" class="v2-mode-badge" data-mode-badge hidden title="Active prompt mode — click to change"></button>
          </div>

          <button type="button" class="v2-ctxmeter" data-usage-meter hidden title="Click to open Trace Studio (sections, context growth, and exact provider wire payload)"></button>

          <div class="compose-right">
            <button type="button" class="v2-dial-chip" data-access-btn title="Permission level"></button>
            <button type="button" class="v2-dial-chip" data-effort-btn title="Thinking depth (Shift+Tab)"></button>
            <button type="button" class="v2-dial-chip v2-model-chip" data-model-btn title="Choose who answers (check 2+ to compare side by side)"></button>
            <button type="button" class="danger-btn" data-stop-btn hidden>Stop</button>
            <button type="button" class="ghost-btn" data-queue-btn hidden title="Queue below the active reply — runs after this turn finishes">Queue</button>
            <button type="button" class="btn-primary" data-send-btn>Send</button>
          </div>
        </div>

        <div class="v2-mini-pop" data-effort-pop hidden role="menu" aria-label="Thinking depth">
          <div class="v2-mini-pop-hdr">Thinking depth</div>
          <div class="v2-mini-pop-list" data-effort-seg>
            ${EFFORT_ORDER.map(level => `
              <button type="button" class="v2-mini-row" data-effort="${level}">
                <span class="v2-mini-check" aria-hidden="true"></span>
                <span class="v2-mini-lbl">${EFFORT_LABELS[level]}</span>
              </button>
            `).join('')}
          </div>
          <div class="v2-mini-pop-foot">Shift+Tab cycles thinking depth</div>
        </div>

        <div class="v2-mini-pop v2-access-pop" data-access-pop hidden role="menu" aria-label="Permission level">
          <div class="v2-mini-pop-hdr">Freedom</div>
          <div class="v2-mini-pop-list" data-access-seg>
            ${['look', 'ask', 'full'].map(mode => `
              <button type="button" class="v2-mini-row v2-access-row" data-access="${mode}">
                <span class="v2-mini-check" aria-hidden="true"></span>
                <span class="v2-mini-col">
                  <span class="v2-mini-lbl">${ACCESS_META[mode].label}</span>
                  <span class="v2-mini-desc">${ACCESS_META[mode].desc}</span>
                </span>
              </button>
            `).join('')}
          </div>
          <div class="v2-mini-pop-foot capability-note" data-cap-note hidden></div>
        </div>

        <div class="picker-popover" data-picker hidden>
          <div class="picker-hdr">
            <input type="search" class="picker-search" data-picker-search placeholder="Filter AI agents or models…" />
            <div class="picker-hint">Click one model — or check 2+ boxes to compare side by side.</div>
          </div>
          <div class="picker-list" data-picker-list></div>
        </div>
        <div class="mention-popover" data-mention hidden></div>
        <div class="snippet-popover" data-snippet hidden role="listbox" aria-label="Snippets"></div>
      </div>
    `;

    this.el = {
      box: this.hostEl.querySelector('[data-composer-box]'),
      branchBanner: this.hostEl.querySelector('[data-branch-banner]'),
      branchText: this.hostEl.querySelector('[data-branch-text]'),
      clearBranch: this.hostEl.querySelector('[data-clear-branch]'),
      chips: this.hostEl.querySelector('[data-chips]'),
      input: this.hostEl.querySelector('[data-input]'),
      toolsDetails: this.hostEl.querySelector('[data-tools-details]'),
      modeWrap: this.hostEl.querySelector('[data-mode-wrap]'),
      modeSelect: this.hostEl.querySelector('[data-mode-select]'),
      modeBadge: this.hostEl.querySelector('[data-mode-badge]'),
      ctxBtn: this.hostEl.querySelector('[data-ctx-btn]'),
      toolsInspectCtx: this.hostEl.querySelector('[data-tools-inspect-ctx]'),
      attachBtn: this.hostEl.querySelector('[data-attach-btn]'),
      toolsSnippets: this.hostEl.querySelector('[data-tools-snippets]'),
      toolsTree: this.hostEl.querySelector('[data-tools-tree]'),
      toolsFiles: this.hostEl.querySelector('[data-tools-files]'),
      toolsDiff: this.hostEl.querySelector('[data-tools-diff]'),
      toolsCompact: this.hostEl.querySelector('[data-tools-compact]'),
      toolsLiveTerm: this.hostEl.querySelector('[data-tools-live-term]'),
      fileInput: this.hostEl.querySelector('[data-file-input]'),
      micBtn: this.hostEl.querySelector('[data-mic-btn]'),
      usageMeter: this.hostEl.querySelector('[data-usage-meter]'),
      accessBtn: this.hostEl.querySelector('[data-access-btn]'),
      effortBtn: this.hostEl.querySelector('[data-effort-btn]'),
      modelBtn: this.hostEl.querySelector('[data-model-btn]'),
      stopBtn: this.hostEl.querySelector('[data-stop-btn]'),
      queueBtn: this.hostEl.querySelector('[data-queue-btn]'),
      sendBtn: this.hostEl.querySelector('[data-send-btn]'),
      effortPop: this.hostEl.querySelector('[data-effort-pop]'),
      effortSeg: this.hostEl.querySelector('[data-effort-seg]'),
      accessPop: this.hostEl.querySelector('[data-access-pop]'),
      accessSeg: this.hostEl.querySelector('[data-access-seg]'),
      capNote: this.hostEl.querySelector('[data-cap-note]'),
      picker: this.hostEl.querySelector('[data-picker]'),
      pickerSearch: this.hostEl.querySelector('[data-picker-search]'),
      pickerList: this.hostEl.querySelector('[data-picker-list]'),
      mention: this.hostEl.querySelector('[data-mention]'),
      snippet: this.hostEl.querySelector('[data-snippet]'),
      askDestSeg: this.hostEl.querySelector('[data-ask-dest-seg]'),
    };
  }

  _setOpenPop(which) {
    this.openPop = which;
    this.el.picker.hidden = which !== 'picker';
    this.el.effortPop.hidden = which !== 'effort';
    this.el.accessPop.hidden = which !== 'access';
    if (which) {
      if (this.el.toolsDetails) this.el.toolsDetails.open = false;
      this._closeMention();
      this._closeSnippets({ silent: true });
    }
    if (which === 'picker') {
      this._renderPicker();
      if (!isTouchKeyboardDevice()) this.el.pickerSearch.focus();
    }
  }

  closeTransient() {
    if (this.openPop) { this._setOpenPop(null); return true; }
    if (this.el.toolsDetails && this.el.toolsDetails.open) { this.el.toolsDetails.open = false; return true; }
    if (this.mentionOpen) { this._closeMention(); return true; }
    if (this.snippetOpen) { this._closeSnippets({ silent: true }); return true; }
    return false;
  }

  _bindEvents() {
    this._onDocClick = e => {
      if (this.openPop && !this.el.box.contains(e.target)) {
        this._setOpenPop(null);
      }
      if (this.el.toolsDetails && this.el.toolsDetails.open && !this.el.toolsDetails.contains(e.target)) {
        this.el.toolsDetails.open = false;
      }
      if (this.mentionOpen && !this.el.box.contains(e.target)) {
        this._closeMention();
      }
      if (this.snippetOpen && !this.el.box.contains(e.target)) {
        this._closeSnippets({ silent: true });
      }
    };
    document.addEventListener('click', this._onDocClick);

    if (this.el.askDestSeg) {
      this.el.askDestSeg.addEventListener('click', e => {
        const btn = e.target.closest('[data-dest]');
        if (!btn || btn.disabled) return;
        this.askDestMode = btn.dataset.dest;
        this.sync();
      });
    }

    this.el.clearBranch.addEventListener('click', () => this.clearBranchMode());

    this.el.modelBtn.addEventListener('click', e => {
      e.stopPropagation();
      this._setOpenPop(this.openPop === 'picker' ? null : 'picker');
    });

    this.el.effortBtn.addEventListener('click', e => {
      e.stopPropagation();
      this._setOpenPop(this.openPop === 'effort' ? null : 'effort');
    });

    this.el.accessBtn.addEventListener('click', e => {
      e.stopPropagation();
      this._setOpenPop(this.openPop === 'access' ? null : 'access');
    });

    this.el.modeBadge.addEventListener('click', e => {
      e.stopPropagation();
      this._setOpenPop(null);
      if (this.el.toolsDetails) this.el.toolsDetails.open = !this.el.toolsDetails.open;
    });

    this.el.pickerSearch.addEventListener('input', () => {
      this.pickerFilter = this.el.pickerSearch.value;
      this._renderPicker();
    });

    this.el.pickerList.addEventListener('click', e => {
      const check = e.target.closest('input[type="checkbox"]');
      const row = e.target.closest('[data-pick-key]');
      if (!row) return;
      const target = {
        agentId: row.dataset.agentId,
        accountId: row.dataset.accountId || 'default',
        modelId: row.dataset.modelId,
        modelLabel: row.dataset.modelLabel,
      };
      if (check) {
        const cur = [...(this.store.selectedTargets || [])];
        const idx = cur.findIndex(t => this._sameTarget(t, target));
        if (idx >= 0) {
          if (cur.length > 1) cur.splice(idx, 1);
        } else {
          cur.push(target);
        }
        this.store.selectedTargets = cur;
      } else {
        this.store.selectedTargets = [target];
        this._setOpenPop(null);
      }
      this.store.savePreferences('targets');
      this._reconcileAccessForTargets();
      this.sync();
      if (this.openPop === 'picker') this._renderPicker();
    });

    this.el.modeSelect.addEventListener('change', async () => {
      const val = this.el.modeSelect.value || '';
      this.store.selectedModeKey = val;
      this.store.savePreferences('mode');
      this.sync();
      if (this.store.activeConvId) {
        api(`/api/v2/conversations/${encodeURIComponent(this.store.activeConvId)}/mode`, {
          method: 'POST',
          body: { modeKey: val },
        }).catch(() => {});
      }
    });

    this.el.attachBtn.addEventListener('click', () => {
      if (this.el.toolsDetails) this.el.toolsDetails.open = false;
      this.el.fileInput.click();
    });

    if (this.el.toolsSnippets) {
      this.el.toolsSnippets.addEventListener('click', e => {
        e.stopPropagation();
        if (this.el.toolsDetails) this.el.toolsDetails.open = false;
        this.openSnippetPicker();
      });
    }

    if (this.onInspectContext && !this.compact) {
      if (this.el.usageMeter) {
        this.el.usageMeter.addEventListener('click', () => {
          if (this.store.activeConvId) this.onInspectContext('window');
        });
      }
      if (this.el.toolsInspectCtx) {
        this.el.toolsInspectCtx.addEventListener('click', () => {
          if (this.el.toolsDetails) this.el.toolsDetails.open = false;
          if (this.store.activeConvId) this.onInspectContext('window');
        });
      }
    }

    if (this.onOpenContext) {
      this.el.ctxBtn.hidden = false;
      this.el.ctxBtn.addEventListener('click', () => {
        if (this.el.toolsDetails) this.el.toolsDetails.open = false;
        this.onOpenContext();
      });
    }

    if (this.onOpenTree && !this.compact) {
      this.el.toolsTree.hidden = false;
      this.el.toolsTree.addEventListener('click', () => {
        if (this.el.toolsDetails) this.el.toolsDetails.open = false;
        this.onOpenTree();
      });
    }

    if (this.onOpenFiles && !this.compact) {
      this.el.toolsFiles.hidden = false;
      this.el.toolsFiles.addEventListener('click', () => {
        if (this.el.toolsDetails) this.el.toolsDetails.open = false;
        this.onOpenFiles();
      });
    }

    if (this.onOpenDiff && !this.compact) {
      this.el.toolsDiff.hidden = false;
      this.el.toolsDiff.addEventListener('click', () => {
        if (this.el.toolsDetails) this.el.toolsDetails.open = false;
        this.onOpenDiff();
      });
    }

    if (!this.compact) {
      this.el.toolsCompact.addEventListener('click', async () => {
        if (this.el.toolsDetails) this.el.toolsDetails.open = false;
        if (!this.store.activeConvId) return this.onToast('Open a conversation first.');
        try {
          const target = (this.store.selectedTargets && this.store.selectedTargets[0]) || null;
          await api(`/api/v2/conversations/${encodeURIComponent(this.store.activeConvId)}/compact`, { method: 'POST', body: { target } });
          this.onToast('Compacting conversation…');
        } catch (err) {
          this.onToast(err.message || 'Could not compact conversation.');
        }
      });
    }

    if (this.onOpenLiveTerminal && !this.compact) {
      this.el.toolsLiveTerm.hidden = false;
      this.el.toolsLiveTerm.addEventListener('click', () => {
        if (this.el.toolsDetails) this.el.toolsDetails.open = false;
        this.onOpenLiveTerminal();
      });
    }

    if (typeof this.wireSpeech === 'function') {
      try {
        this.el.micBtn.hidden = false;
        this.wireSpeech(this.el.input, this.el.micBtn, () => this._autoGrow());
      } catch {
        this.el.micBtn.hidden = true;
      }
    }

    this.el.capNote.addEventListener('click', e => {
      const btn = e.target.closest('[data-open-live-term]');
      if (btn && this.onOpenLiveTerminal) {
        this._setOpenPop(null);
        this.onOpenLiveTerminal();
      }
    });

    this.el.effortSeg.addEventListener('click', e => {
      const btn = e.target.closest('[data-effort]');
      if (!btn || btn.disabled) return;
      this.store.selectedEffort = btn.dataset.effort;
      this.store.savePreferences('effort');
      this._setOpenPop(null);
      this.sync();
    });

    this.el.accessSeg.addEventListener('click', e => {
      const btn = e.target.closest('[data-access]');
      if (!btn) return;
      if (btn.disabled) {
        this.onToast(btn.title || 'Not supported by the selected AI.');
        return;
      }
      this.store.selectedAccess = btn.dataset.access;
      this.store.savePreferences('access');
      this._setOpenPop(null);
      this.sync();
    });

    this.el.input.addEventListener('input', () => {
      this._lastAutoChip = null;
      this._autoGrow();
      if (this._checkSnippets()) return;
      this._checkMention();
    });

    this.el.input.addEventListener('click', () => {
      if (this.snippetOpen && !this.snippetDetached) this._checkSnippets();
    });

    this.el.input.addEventListener('focus', () => {
      if (typeof this.onFocusChange === 'function') this.onFocusChange(true);
    });

    this.el.input.addEventListener('blur', () => {
      if (typeof this.onFocusChange === 'function') this.onFocusChange(false);
    });

    this.el.input.addEventListener('keydown', e => {
      if (e.isComposing) return;
      // Alt+; opens the snippet picker; Alt+Shift+; saves the selection/draft as a snippet.
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'Semicolon') {
        e.preventDefault();
        e.stopPropagation();
        if (e.shiftKey) this.saveSelectionAsSnippet();
        else this.openSnippetPicker();
        return;
      }
      // Undo immediately after an auto-chipped paste restores it inline in the box.
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z' && this._lastAutoChip) {
        const info = this._lastAutoChip;
        this._lastAutoChip = null;
        if (this.parts.some(p => p.id === info.partId)) {
          e.preventDefault();
          this.inlinePart(info.partId, info.selStart, info.selEnd);
          return;
        }
      }
      // Inline snippet popover: arrows navigate, Enter or Tab inserts, Esc keeps typed text.
      if (this.snippetOpen && !this.snippetDetached) {
        if (this._handleSnippetListKeydown(e)) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          this._closeSnippets({ silent: true });
          return;
        }
      }
      // After inserting a snippet with blanks ($1, $@, ${...}), Tab walks them.
      if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && this.snippetStops) {
        if (this._selectNextSnipStop()) {
          e.preventDefault();
          return;
        }
      }
      if (e.key === 'Escape') {
        if (this.openPop) { this._setOpenPop(null); e.preventDefault(); return; }
        if (this.el.toolsDetails && this.el.toolsDetails.open) { this.el.toolsDetails.open = false; e.preventDefault(); return; }
        if (this.mentionOpen) { this._closeMention(); e.preventDefault(); return; }
      }
      if (e.key === 'Tab' && e.shiftKey) {
        e.preventDefault();
        const curIdx = EFFORT_ORDER.indexOf(this.store.selectedEffort);
        this.store.selectedEffort = EFFORT_ORDER[(curIdx + 1) % EFFORT_ORDER.length];
        this.store.savePreferences('effort');
        this.sync();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        this.submit();
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        if (this.mentionOpen && this.mentionItems.length) {
          e.preventDefault();
          this._pickMention(this.mentionItems[0]);
          return;
        }
        // Touch keyboards have no Shift+Enter: keep Return = newline (matches v1).
        if (isTouchKeyboardDevice()) return;
        e.preventDefault();
        this.submit();
      }
    });

    // Paste images straight into the composer; turn very large text pastes into
    // a clickable chip (one-click "inline" or Ctrl+Z moves it right into the box).
    this.el.input.addEventListener('paste', e => {
      const cd = e.clipboardData;
      if (!cd) return;
      const fromFiles = Array.from(cd.files || []).filter(looksLikeImageFile);
      const fromItems = Array.from(cd.items || [])
        .map(it => (it && (it.kind === 'file' || (it.type && it.type.startsWith('image/'))) ? it.getAsFile() : null))
        .filter(looksLikeImageFile);
      const imageFiles = fromFiles.length ? fromFiles : fromItems;
      if (imageFiles.length) {
        e.preventDefault();
        e.stopPropagation();
        this.addImageFiles(imageFiles);
        return;
      }
      const pasted = cd.getData ? cd.getData('text/plain') : '';
      if (!pasted) return;
      const lines = countTextLines(pasted);
      if (pasted.length >= PASTE_CHIP_CHARS || lines >= PASTE_CHIP_LINES) {
        e.preventDefault();
        const ta = this.el.input;
        const part = makePastedPart(pasted);
        this.parts.push(part);
        this._lastAutoChip = { partId: part.id, selStart: ta.selectionStart || 0, selEnd: ta.selectionEnd || 0 };
        this._renderChips();
        this.sync();
      }
    });

    this.el.box.addEventListener('dragover', e => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
        e.preventDefault();
        this.el.box.classList.add('is-dragover');
      }
    });
    this.el.box.addEventListener('dragleave', e => {
      if (!this.el.box.contains(e.relatedTarget)) this.el.box.classList.remove('is-dragover');
    });
    this.el.box.addEventListener('drop', e => {
      this.el.box.classList.remove('is-dragover');
      const imgs = Array.from((e.dataTransfer && e.dataTransfer.files) || []).filter(looksLikeImageFile);
      if (!imgs.length) return;
      e.preventDefault();
      this.addImageFiles(imgs);
    });

    this.el.fileInput.addEventListener('change', () => {
      const picked = Array.from(this.el.fileInput.files || []);
      this.el.fileInput.value = '';
      if (picked.length) this.addImageFiles(picked);
    });

    this.el.chips.addEventListener('click', e => {
      const inl = e.target.closest('[data-inline-part]');
      if (inl) {
        this.inlinePart(inl.dataset.inlinePart);
        return;
      }
      const rm = e.target.closest('[data-rm-part]');
      if (rm) {
        if (this._lastAutoChip && this._lastAutoChip.partId === rm.dataset.rmPart) this._lastAutoChip = null;
        this.parts = this.parts.filter(p => p.id !== rm.dataset.rmPart);
        this._renderChips();
        this.sync();
        return;
      }
      const rmImg = e.target.closest('[data-rm-img]');
      if (rmImg) {
        this.images = this.images.filter(i => i.id !== rmImg.dataset.rmImg);
        this._renderChips();
        this.sync();
        return;
      }
      const imgInspect = e.target.closest('[data-inspect-img]');
      if (imgInspect && this.onInspectImage) {
        const img = this.images.find(i => i.id === imgInspect.dataset.inspectImg);
        if (img && img.preview) this.onInspectImage({ src: img.preview, label: img.label || 'Image' });
        return;
      }
      const lbl = e.target.closest('[data-inspect-part]');
      if (lbl && this.onInspectPart) {
        const part = this.parts.find(p => p.id === lbl.dataset.inspectPart);
        if (part) this.onInspectPart(part);
      }
    });

    this.el.mention.addEventListener('click', e => {
      const btn = e.target.closest('[data-mention-path]');
      if (!btn) return;
      this._pickMention({ path: btn.dataset.mentionPath });
    });

    this.el.snippet.addEventListener('mousedown', e => {
      const row = e.target.closest('[data-snip-idx]');
      if (!row) return;
      e.preventDefault();
      this._pickSnippet(Number(row.dataset.snipIdx));
    });

    this.el.sendBtn.addEventListener('click', () => this.submit());
    if (this.el.queueBtn) {
      this.el.queueBtn.addEventListener('click', () => this.submit({ forceQueue: true }));
    }
    this.el.stopBtn.addEventListener('click', async () => {
      if (!this.store.activeConvId) return;
      try {
        await api(`/api/v2/conversations/${encodeURIComponent(this.store.activeConvId)}/stop`, { method: 'POST', body: {} });
        this.onToast('Stopped current reply.');
      } catch (e) {
        this.onToast(e.message);
      }
    });
  }

  dispose() {
    document.removeEventListener('click', this._onDocClick);
  }

  _sameTarget(a, b) {
    return a.agentId === b.agentId && (a.accountId || 'default') === (b.accountId || 'default') && a.modelId === b.modelId;
  }

  _autoGrow() {
    const ta = this.el.input;
    ta.style.height = 'auto';
    ta.style.height = Math.min(220, Math.max(44, ta.scrollHeight)) + 'px';
  }

  async addImageFiles(files) {
    // Snapshot immediately: FileList and DataTransfer items are live and may clear after await.
    const picked = Array.from(files || []).filter(looksLikeImageFile);
    let added = 0;
    let firstError = null;
    for (const file of picked) {
      if (this.images.length >= MAX_IMAGES) {
        this.onToast(`Up to ${MAX_IMAGES} images per message.`);
        break;
      }
      try {
        const img = await compressImageFile(file);
        if (this.addImageData(img)) added++;
      } catch (err) {
        firstError = firstError || err;
      }
    }
    if (firstError) this.onToast(firstError.message || 'Could not add image.');
    return added;
  }

  _addImageFile(file) {
    return this.addImageFiles(file ? [file] : []);
  }

  addPart(part) {
    if (!part) return;
    const id = part.id || ('part_' + Math.random().toString(36).slice(2, 9));
    if (part.kind === 'project-memory') {
      this.parts = this.parts.filter(p => p.kind !== 'project-memory');
    } else if (this.parts.some(p => p.id === id)) {
      return;
    }
    this.parts.push({ ...part, id });
    this._renderChips();
  }

  setProjectMemory(mem) {
    this.parts = this.parts.filter(p => p.kind !== 'project-memory');
    if (mem) this.parts.unshift(mem);
    this._renderChips();
  }

  removePart(id) {
    if (this._lastAutoChip && this._lastAutoChip.partId === id) this._lastAutoChip = null;
    this.parts = this.parts.filter(p => p.id !== id);
    this._renderChips();
  }

  inlinePart(id, selStart = null, selEnd = null) {
    const idx = this.parts.findIndex(p => p.id === id);
    if (idx < 0) return;
    const part = this.parts[idx];
    this.parts.splice(idx, 1);
    if (this._lastAutoChip && this._lastAutoChip.partId === id) this._lastAutoChip = null;
    const ta = this.el && this.el.input;
    if (ta) {
      const insert = String(part.text || '');
      if (typeof selStart === 'number' && typeof selEnd === 'number') {
        const before = ta.value.slice(0, selStart);
        const after = ta.value.slice(selEnd);
        ta.value = before + insert + after;
        const pos = before.length + insert.length;
        try { ta.setSelectionRange(pos, pos); } catch {}
      } else if (ta.value.trim()) {
        ta.value = ta.value.replace(/\s*$/, '\n\n') + insert;
      } else {
        ta.value = insert;
      }
      this._autoGrow();
      ta.focus();
    }
    this._renderChips();
    this.sync();
  }

  getParts() {
    return this.parts.slice();
  }

  getDraftText() {
    return this.el && this.el.input ? this.el.input.value : '';
  }

  setText(text, { append = false } = {}) {
    if (!this.el || !this.el.input) return;
    const next = String(text || '');
    if (append && this.el.input.value.trim()) {
      this.el.input.value = this.el.input.value.replace(/\s*$/, '\n\n') + next;
    } else {
      this.el.input.value = next;
    }
    this._autoGrow();
    this.sync();
  }

  addImageData(img) {
    if (!img || !img.data) return false;
    if (this.images.length >= MAX_IMAGES) {
      this.onToast(`Up to ${MAX_IMAGES} images per message.`);
      return false;
    }
    const mimeType = img.mimeType || img.mime || 'image/jpeg';
    this.images.push({
      id: img.id || ('img_' + Math.random().toString(36).slice(2, 9)),
      label: img.label || img.name || 'Attached image',
      mimeType,
      data: img.data,
      preview: img.preview || `data:${mimeType};base64,${img.data}`,
    });
    this._renderChips();
    this.sync();
    return true;
  }

  clearAttachments() {
    this.parts = [];
    this.images = [];
    this._renderChips();
  }

  setBranchMode(parentId, bannerText, prefillText = '', prefillParts = null) {
    this.branchParentId = parentId;
    this.branchBannerText = bannerText;
    if (prefillText !== undefined && prefillText !== null && (prefillText || Array.isArray(prefillParts))) {
      this.el.input.value = String(prefillText || '');
      this._autoGrow();
    }
    if (Array.isArray(prefillParts)) {
      const mem = this.parts.find(p => p.kind === 'project-memory');
      this.parts = prefillParts
        .filter(p => p && p.kind !== 'image' && p.kind !== 'project-memory' && p.text)
        .map(p => ({ ...p, id: p.id || ('part_' + Math.random().toString(36).slice(2, 9)) }));
      if (mem) this.parts.unshift(mem);
      this._renderChips();
    }
    this.sync();
    this.el.input.focus();
  }

  clearBranchMode() {
    this.branchParentId = null;
    this.branchBannerText = '';
    this.sync();
  }

  focus() {
    this.el.input.focus();
  }

  _currentCwd() {
    return (this.store.conversation && this.store.conversation.cwd) || this.store.draftCwd || '';
  }

  async _checkMention() {
    const cwd = this._currentCwd();
    if (!cwd) { this._closeMention(); return; }
    const ta = this.el.input;
    const pos = ta.selectionStart || 0;
    const before = ta.value.slice(0, pos);
    const m = /(?:^|\s)@([^\s@]{0,60})$/.exec(before);
    if (!m) { this._closeMention(); return; }
    const query = m[1];
    this.mentionRange = { start: pos - query.length - 1, end: pos };
    try {
      const res = await api(`/api/v2/files/search?cwd=${encodeURIComponent(cwd)}&q=${encodeURIComponent(query)}`);
      this.mentionItems = (res.files || []).slice(0, 10);
      if (!this.mentionItems.length) { this._closeMention(); return; }
      this.mentionOpen = true;
      this.el.mention.hidden = false;
      this.el.mention.innerHTML = this.mentionItems.map((f, i) =>
        `<button type="button" class="mention-item ${i === 0 ? 'active' : ''}" data-mention-path="${esc(f.path)}">@${esc(f.path)}</button>`
      ).join('');
    } catch {
      this._closeMention();
    }
  }

  async _pickMention(item) {
    const cwd = this._currentCwd();
    if (this.mentionRange) {
      const ta = this.el.input;
      ta.value = ta.value.slice(0, this.mentionRange.start) + ta.value.slice(this.mentionRange.end);
      ta.selectionStart = ta.selectionEnd = this.mentionRange.start;
    }
    this._closeMention();
    if (!cwd) return;
    try {
      const res = await api(`/api/v2/files/read?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(item.path)}`);
      this.addPart({
        id: `file_${item.path}`,
        kind: 'file',
        label: item.path,
        path: item.path,
        text: (res.file && res.file.content) || '',
      });
    } catch (e) {
      this.onToast(`Could not attach ${item.path}: ${e.message}`);
    }
    this.el.input.focus();
  }

  _closeMention() {
    this.mentionOpen = false;
    this.mentionItems = [];
    this.mentionRange = null;
    this.el.mention.hidden = true;
  }

  _snippetTrigger() {
    if (this.getSnippetTrigger) {
      try {
        const t = this.getSnippetTrigger();
        if (typeof t === 'string' && t.trim()) return t.trim();
      } catch {}
    }
    return this._serverTrigger || ';;';
  }

  invalidateSnippets() {
    this._snipCache = null;
  }

  async _loadSnippets(force = false) {
    const convId = this.store.activeConvId ? `v2:${this.store.activeConvId}` : '';
    const cwd = this._currentCwd();
    const cacheKey = `${convId}|${cwd}`;
    const c = this._snipCache;
    if (!force && c && c.key === cacheKey && Date.now() - c.at < 4000) return c.data;
    const qs = new URLSearchParams();
    if (convId) qs.set('id', convId);
    if (cwd) qs.set('cwd', cwd);
    const url = '/api/snippets' + (qs.toString() ? '?' + qs.toString() : '');
    const data = await api(url);
    if (data && typeof data.trigger === 'string' && data.trigger.trim()) {
      this._serverTrigger = data.trigger.trim();
    }
    this._snipCache = { key: cacheKey, at: Date.now(), data };
    return data;
  }

  _checkSnippets() {
    const ta = this.el.input;
    if (!ta) return false;
    // The blank-walking session ends by itself once no placeholder remains.
    if (this.snippetStops) {
      SNIP_STOP_RE.lastIndex = 0;
      this.snippetStops = SNIP_STOP_RE.test(ta.value);
      SNIP_STOP_RE.lastIndex = 0;
    }
    if (this.snippetDetached) return false;
    const hit = snipQueryAt(ta.value, ta.selectionStart, ta.selectionEnd, this._snippetTrigger());
    if (!hit) {
      if (this.snippetOpen) this._closeSnippets({ silent: true });
      return false;
    }
    if (!this.snippetOpen) {
      this._closeMention();
      if (this.openPop) this._setOpenPop(null);
      this.snippetOpen = true;
      this.snippetDetached = false;
      this.snippetSel = 0;
      this.el.snippet.innerHTML = '<div class="snippet-rows" data-snip-rows></div>';
      this.el.snippet.hidden = false;
    }
    this.snippetRange = [hit.start, hit.end];
    this.snippetQuery = hit.query;
    this._paintSnippets();
    return true;
  }

  openSnippetPicker() {
    if (!this.el || !this.el.snippet) return;
    if (this.snippetDetached && this.snippetOpen) {
      this._closeSnippets();
      return;
    }
    this._closeMention();
    if (this.openPop) this._setOpenPop(null);
    const ta = this.el.input;
    this.snippetOpen = true;
    this.snippetDetached = true;
    this.snippetSel = 0;
    this.snippetQuery = '';
    this.snippetRange = ta ? [ta.selectionStart, ta.selectionEnd] : [0, 0];
    this.el.snippet.innerHTML = `
      <div class="snippet-search-row">
        <span class="snippet-lead">${esc(this._snippetTrigger())}</span>
        <input type="text" class="snippet-search" data-snip-search placeholder="snippet · enter inserts · esc closes" spellcheck="false" autocomplete="off" />
      </div>
      <div class="snippet-rows" data-snip-rows></div>
    `;
    this.el.snippet.hidden = false;
    const inp = this.el.snippet.querySelector('[data-snip-search]');
    if (inp) {
      inp.addEventListener('input', () => {
        this.snippetSel = 0;
        this.snippetQuery = inp.value;
        this._paintSnippets();
      });
      inp.addEventListener('keydown', e => {
        if (e.isComposing) return;
        e.stopPropagation();
        if (this._handleSnippetListKeydown(e)) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          this._closeSnippets();
        }
      });
      inp.focus();
    }
    this._paintSnippets();
  }

  _handleSnippetListKeydown(e) {
    const n = (this.snippetItems || []).length;
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && n) {
      e.preventDefault();
      this.snippetSel = ((this.snippetSel || 0) + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
      this._paintSnippetRows();
      return true;
    }
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.ctrlKey && !e.metaKey && n) {
      e.preventDefault();
      this._pickSnippet(this.snippetSel || 0);
      return true;
    }
    return false;
  }

  _closeSnippets({ silent = false } = {}) {
    if (!this.snippetOpen && !this.snippetDetached) return;
    const wasDetached = this.snippetDetached;
    this.snippetOpen = false;
    this.snippetDetached = false;
    this.snippetItems = [];
    this.snippetRange = null;
    this.snippetSel = 0;
    if (this.el && this.el.snippet) {
      this.el.snippet.hidden = true;
      this.el.snippet.innerHTML = '';
    }
    if (wasDetached && !silent && this.el && this.el.input) {
      this.el.input.focus();
    }
  }

  async _paintSnippets() {
    const host = this.el && this.el.snippet && this.el.snippet.querySelector('[data-snip-rows]');
    if (!host || !this.snippetOpen) return;
    const q = this.snippetQuery || '';
    const reqSeq = ++this._snipReqSeq;
    let data;
    try {
      if (!host.childElementCount) host.innerHTML = '<div class="snippet-hint">loading…</div>';
      data = await this._loadSnippets();
    } catch (e) {
      if (!this.snippetOpen || reqSeq !== this._snipReqSeq) return;
      host.innerHTML = `<div class="snippet-hint">${esc(e.message || 'could not load snippets')}</div>`;
      return;
    }
    if (!this.snippetOpen || reqSeq !== this._snipReqSeq || (this.snippetQuery || '') !== q) return;
    const ranked = rankSnippets(data.items || [], q);
    const list = ranked.slice(0, 20).map(s => ({ ...s, row: 'snip' }));
    if (q && !ranked.length && /^[a-z0-9_-]+$/i.test(q) && this.onOpenSnippetForm) {
      list.push({ row: 'new', name: q.toLowerCase() });
    }
    this.snippetItems = list;
    this.snippetSel = Math.min(this.snippetSel || 0, Math.max(0, list.length - 1));
    if (!list.length) {
      host.innerHTML = '<div class="snippet-hint">' + (
        q ? 'no snippet matches' : 'no snippets yet — select text in the composer and press alt+shift+; to save one'
      ) + '</div>';
      return;
    }
    this._paintSnippetRows();
  }

  _paintSnippetRows() {
    const host = this.el && this.el.snippet && this.el.snippet.querySelector('[data-snip-rows]');
    if (!host) return;
    const list = this.snippetItems || [];
    const sel = this.snippetSel || 0;
    let html = '';
    let lastGroup = null;
    list.forEach((s, i) => {
      const group = s.row === 'new' ? 'new' : (s.kind === 'snippet' ? 'snippets' : 'templates');
      if (group !== lastGroup) {
        html += `<div class="snippet-group">${group}</div>`;
        lastGroup = group;
      }
      if (s.row === 'new') {
        html += `<button type="button" class="snippet-row snippet-new${i === sel ? ' active' : ''}" role="option" aria-selected="${i === sel}" data-snip-idx="${i}">`
          + `<span class="snippet-name">＋ ${esc(s.name)}</span>`
          + `<span class="snippet-desc">save a new snippet with this name</span>`
          + `</button>`;
        return;
      }
      const meta = [s.scope === 'project' ? 'project' : '', s.uses ? `${s.uses}×` : ''].filter(Boolean).join(' · ');
      html += `<button type="button" class="snippet-row${i === sel ? ' active' : ''}" role="option" aria-selected="${i === sel}" data-snip-idx="${i}" title="${esc(String(s.body || '').slice(0, 400))}">`
        + `<span class="snippet-name">${esc(s.name)}</span>`
        + `<span class="snippet-desc">${esc(s.description || '')}</span>`
        + (meta ? `<span class="snippet-meta">${esc(meta)}</span>` : '')
        + `</button>`;
    });
    host.innerHTML = html;
    const cur = host.querySelector('.snippet-row.active');
    if (cur) cur.scrollIntoView({ block: 'nearest' });
  }

  _pickSnippet(i) {
    const s = (this.snippetItems || [])[i];
    if (!s) return;
    const range = this.snippetRange || [0, 0];
    const ta = this.el.input;
    const inline = this.snippetOpen && !this.snippetDetached;
    if (s.row === 'new') {
      this._closeSnippets({ silent: true });
      if (ta && inline) this._replaceRange(ta, range, '');
      if (this.onOpenSnippetForm) {
        this.onOpenSnippetForm({
          name: s.name,
          body: '',
          cwd: this._currentCwd(),
          id: this.store.activeConvId ? `v2:${this.store.activeConvId}` : '',
        }, () => this.invalidateSnippets());
      }
      return;
    }
    this._closeSnippets({ silent: true });
    if (!ta) return;
    this._insertSnippetText(ta, s.body, range);
    fetch('/api/snippets/used', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: s.path }),
    }).catch(() => {});
    if (this._snipCache) this._snipCache.at = 0;
  }

  _replaceRange(ta, range, text) {
    ta.focus();
    const [a, b] = range;
    ta.setSelectionRange(Math.min(a, ta.value.length), Math.min(b, ta.value.length));
    let done = false;
    try { done = document.execCommand('insertText', false, text); } catch {}
    if (!done) {
      ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, 'end');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  _insertSnippetText(ta, body, range) {
    let text = String(body || '').replace(/\s+$/, '');
    const [a, b] = range;
    const after = ta.value.slice(b, b + 1);
    const before = a > 0 ? ta.value[a - 1] : '';
    if (before && !/\s/.test(before)) text = ' ' + text;
    if (after && !/\s/.test(after)) text += ' ';
    else if (!after && !text.includes('\n')) text += ' ';
    this._replaceRange(ta, range, text);
    const insertedFrom = a;
    const insertedTo = a + text.length;
    this._autoGrow();
    SNIP_STOP_RE.lastIndex = 0;
    this.snippetStops = SNIP_STOP_RE.test(text);
    SNIP_STOP_RE.lastIndex = 0;
    if (this.snippetStops) this._selectNextSnipStop(insertedFrom, insertedTo);
  }

  _selectNextSnipStop(from = null, to = null) {
    const ta = this.el.input;
    if (!ta) return false;
    const start = typeof from === 'number' ? from : ta.selectionEnd;
    const hit = findNextSnipStop(ta.value, start, to);
    if (!hit) {
      this.snippetStops = false;
      return false;
    }
    ta.focus();
    ta.setSelectionRange(hit[0], hit[1]);
    return true;
  }

  saveSelectionAsSnippet() {
    const ta = this.el && this.el.input;
    if (!ta) return;
    const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd);
    const body = sel.trim() ? sel : ta.value;
    if (!body.trim()) {
      this.onToast('Nothing to save — type or select some text first.');
      return;
    }
    if (!this.onOpenSnippetForm) {
      this.onToast('Snippet form unavailable here.');
      return;
    }
    this.onOpenSnippetForm({
      body,
      cwd: this._currentCwd(),
      id: this.store.activeConvId ? `v2:${this.store.activeConvId}` : '',
    }, () => this.invalidateSnippets());
  }

  _accessSupportForTargets() {
    const targets = this.store.selectedTargets || [];
    const result = {
      look: { ok: true, reason: '' },
      ask: { ok: true, reason: '' },
      full: { ok: true, reason: '' },
    };
    for (const t of targets) {
      const conn = this.store.agents.find(c => c.agentId === t.agentId && (c.account || 'default') === (t.accountId || 'default'));
      if (!conn || !conn.capabilities) continue;
      for (const mode of ['look', 'ask', 'full']) {
        const cap = conn.capabilities[mode];
        if (cap && cap.state !== 'supported') {
          result[mode].ok = false;
          result[mode].reason = `${conn.accountLabel}: ${cap.reason}`;
        }
      }
    }
    return result;
  }

  _reconcileAccessForTargets() {
    const sup = this._accessSupportForTargets();
    if (!sup[this.store.selectedAccess]?.ok) {
      this.store.selectedAccess = sup.full.ok ? 'full' : sup.look.ok ? 'look' : 'ask';
      this.store.savePreferences('access');
    }
  }

  _renderChips() {
    const html = [];
    for (const p of this.parts) {
      const cls = p.kind === 'project-memory' ? 'ctx-chip memory' : p.kind === 'pasted' ? 'ctx-chip pasted' : 'ctx-chip';
      const icon = p.kind === 'project-memory' ? '◈' : p.kind === 'file' ? '▤' : p.kind === 'include-all' ? '⑂' : p.kind === 'pasted' ? '⎘' : '✎';
      let title = 'Click to inspect';
      if (p.kind === 'pasted' && p.preview) {
        title = `${p.preview} — click to preview`;
      } else if (p.kind === 'project-memory') {
        const tok = p.estTokens || (p.text ? Math.ceil(p.text.length / 4) : 0);
        const tokLbl = tok >= 1000 ? `~${Math.round(tok / 1000)}K tokens` : tok > 0 ? `~${tok} tokens` : '';
        const bits = [tokLbl];
        if (p.omitted && p.omitted.evidenceQuotesTotal > 0) {
          bits.push(`${p.omitted.evidenceQuotesIncluded}/${p.omitted.evidenceQuotesTotal} intent quotes`);
        } else if (p.truncated) {
          bits.push('trimmed to fit budget');
        }
        const meta = bits.filter(Boolean).join(' · ');
        title = meta ? `${meta} — click to inspect` : 'Click to inspect';
      }
      const inlineBtn = p.kind === 'pasted'
        ? `<button type="button" class="ctx-chip-inline" data-inline-part="${esc(p.id)}" title="Move pasted text into the box to edit (or press Ctrl+Z right after pasting)">inline</button>`
        : '';
      html.push(`
        <span class="${cls}">
          <span class="ctx-chip-label" data-inspect-part="${esc(p.id)}" title="${esc(title)}">${icon} ${esc(p.label)}</span>
          ${inlineBtn}
          <button type="button" class="ctx-chip-rm" data-rm-part="${esc(p.id)}" aria-label="Remove ${esc(p.label)}">×</button>
        </span>
      `);
    }
    for (const img of this.images) {
      html.push(`
        <span class="ctx-chip">
          <button type="button" class="ctx-img-preview-btn" data-inspect-img="${esc(img.id)}" title="Click to preview ${esc(img.label)}">
            <img class="ctx-img-thumb" src="${esc(img.preview)}" alt="" />
            <span class="ctx-chip-label">${esc(img.label)}</span>
          </button>
          <button type="button" class="ctx-chip-rm" data-rm-img="${esc(img.id)}" aria-label="Remove image">×</button>
        </span>
      `);
    }
    this.el.chips.innerHTML = html.join('');
  }

  _renderPicker() {
    const q = this.pickerFilter.trim().toLowerCase();
    const avail = this.store.agents.filter(a => a.available && a.models && a.models.length);
    const unavail = this.store.agents.filter(a => !a.available || !a.models || !a.models.length);
    const selected = this.store.selectedTargets || [];
    const parts = [];

    for (const conn of avail) {
      const matching = conn.models.filter(m =>
        !q || m.label.toLowerCase().includes(q) || m.id.toLowerCase().includes(q) || conn.accountLabel.toLowerCase().includes(q)
      );
      if (!matching.length) continue;
      const quotaHtml = conn.quota && conn.quota.label ? `<span class="picker-quota">${esc(conn.quota.label)}</span>` : '';
      const askBadge = conn.capabilities && conn.capabilities.ask && conn.capabilities.ask.state === 'supported' ? 'ask' : '';
      const isSelectedModel = m => selected.some(t => t.agentId === conn.agentId && (t.accountId || 'default') === (conn.account || 'default') && t.modelId === m.id);
      const visible = matching.slice(0, 28);
      const visibleIds = new Set(visible.map(m => m.id));
      for (const m of matching) {
        if (isSelectedModel(m) && !visibleIds.has(m.id)) {
          visible.unshift(m);
          visibleIds.add(m.id);
        }
      }
      parts.push(`<div class="picker-group">
        <div class="picker-group-hdr">
          <span>${esc(conn.accountLabel)}${conn.maker ? ' · ' + esc(conn.maker) : ''}</span>
          ${quotaHtml}
        </div>
        ${visible.map(m => {
          const isChecked = isSelectedModel(m);
          return `
            <div class="picker-model-row ${isChecked ? 'checked' : ''}"
                 data-pick-key="${esc(conn.connectionId)}:${esc(m.id)}"
                 data-agent-id="${esc(conn.agentId)}"
                 data-account-id="${esc(conn.account || 'default')}"
                 data-model-id="${esc(m.id)}"
                 data-model-label="${esc(m.label)}">
              <div class="picker-model-left">
                <input type="checkbox" ${isChecked ? 'checked' : ''} aria-label="Include ${esc(m.label)} side by side" />
                <span>${esc(m.label)}</span>
              </div>
              <div class="picker-model-badges">
                ${askBadge ? `<span class="picker-tag">${esc(askBadge)}</span>` : ''}
                ${m.group && m.group !== conn.name ? `<span>${esc(m.group)}</span>` : ''}
              </div>
            </div>
          `;
        }).join('')}
      </div>`);
    }

    if (unavail.length) {
      parts.push(`<details class="picker-unavail-wrap"><summary class="picker-hint">Other agents (${unavail.length} unavailable)</summary>
        ${unavail.map(c => `<div class="picker-unavail"><strong>${esc(c.accountLabel)}</strong> — ${esc(c.unavailableReason || 'Unavailable')}</div>`).join('')}
      </details>`);
    }

    this.el.pickerList.innerHTML = parts.join('') || '<div class="picker-unavail">No matching models found.</div>';
  }

  _computeUsageInfo() {
    if (this.compact || !this.store.activeConvId) return { text: '', title: '', warn: false, clickable: false };
    const path = this.store.getActivePath();
    let lastUsage = null;
    let prevCtx = 0;
    let lastModelId = '';
    let lastAgentId = '';
    let totalCost = 0;
    let hasAnyAssistant = false;
    for (const n of path) {
      if (!n) continue;
      if (n.kind === 'compact') {
        lastUsage = null;
        prevCtx = 0;
        continue;
      }
      if (n.kind === 'assistant' || n.kind === 'merge') {
        hasAnyAssistant = true;
        if (n.modelId || n.modelLabel) lastModelId = n.modelId || n.modelLabel;
        if (n.agentId) lastAgentId = n.agentId;
        if (n.usage) {
          const parsed = parseClientUsage(n.usage, { agentId: n.agentId || '', modelId: n.modelId || n.modelLabel || '' });
          if (parsed) {
            if (parsed.cost > 0) totalCost += parsed.cost;
            if (lastUsage && lastUsage.contextTokens > 0 && !lastUsage.isCumulative) {
              prevCtx = lastUsage.contextTokens;
            }
            lastUsage = parsed;
          }
        }
      }
    }
    if (!lastUsage) {
      return hasAnyAssistant
        ? { text: 'context', title: 'Click to inspect system prompt, injections, and context window', warn: false, clickable: true }
        : { text: '', title: '', warn: false, clickable: false };
    }
    if (lastUsage.isCumulative && !lastUsage.contextTokens) {
      return {
        text: 'context · inspect',
        title: 'Legacy cumulative token record — click to inspect exact per-step context window from the session database.',
        warn: false,
        clickable: true,
      };
    }

    const used = lastUsage.contextTokens || 0;
    const win = lastUsage.contextWindow || inferClientContextWindow(this.store, lastModelId, lastAgentId);
    const delta = lastUsage.contextDelta != null
      ? lastUsage.contextDelta
      : (prevCtx > 0 && used > 0 ? used - prevCtx : null);
    const parts = [];
    let warn = false;
    if (used > 0 && win > 0) {
      const pct = Math.min(100, Math.round((used / win) * 100));
      warn = pct >= 80;
      parts.push(`${warn ? '⚠ ' : ''}${fmtTokens(used, true)}/${fmtTokens(win, true)} (${pct}%)`);
    } else if (used > 0) {
      parts.push(`${fmtTokens(used, true)} ctx`);
    } else if (lastUsage.output > 0) {
      parts.push(`${fmtTokens(lastUsage.output, true)} out`);
    }
    if (delta && used > 0) parts.push(fmtDelta(delta, true));
    if (lastUsage.cacheHitPct >= 5) parts.push(`${lastUsage.cacheHitPct}% cached`);
    if (totalCost > 0) parts.push(`$${totalCost >= 0.1 ? totalCost.toFixed(2) : totalCost.toFixed(3)}`);

    const tipLines = [];
    if (used > 0) {
      tipLines.push(`Context: ${used.toLocaleString()}${win > 0 ? ' / ' + win.toLocaleString() : ''} tokens`);
      if (lastUsage.cacheRead > 0) tipLines.push(`Cached: ${lastUsage.cacheRead.toLocaleString()} (${lastUsage.cacheHitPct}%) · New: ${lastUsage.inputNew.toLocaleString()}`);
      if (lastUsage.cacheWrite > 0) tipLines.push(`Cache write: ${lastUsage.cacheWrite.toLocaleString()}`);
    }
    if (lastUsage.output > 0) tipLines.push(`Last output: ${lastUsage.output.toLocaleString()}` + (lastUsage.thinking > 0 ? ` (${lastUsage.thinking.toLocaleString()} thinking)` : ''));
    if (totalCost > 0) tipLines.push(`Branch cost: $${totalCost.toFixed(4)}`);
    tipLines.push('Click to inspect context window, system prompt, and per-turn growth');

    return { text: parts.join(' · '), title: tipLines.join('\n'), warn, clickable: true };
  }

  sync() {
    const readOnly = !this.compact && !!this.store.activeConvId && this.store.canAct === false;
    if (this.el.box) this.el.box.hidden = readOnly;
    let roBar = this.hostEl.querySelector('[data-v2-readonly-bar]');
    if (readOnly) {
      if (!roBar) {
        roBar = document.createElement('div');
        roBar.className = 'v2-readonly-bar';
        roBar.dataset.v2ReadonlyBar = '1';
        roBar.textContent = 'Read only — you can read this conversation, but not write in it.';
        this.hostEl.appendChild(roBar);
      }
      roBar.hidden = false;
      this.el.input.disabled = true;
      return;
    }
    if (roBar) roBar.hidden = true;
    this.el.input.disabled = false;

    this._renderChips();

    if (this.el.askDestSeg) {
      for (const b of this.el.askDestSeg.querySelectorAll('[data-dest]')) {
        b.classList.toggle('active', b.dataset.dest === this.askDestMode);
      }
    }

    if (this.branchParentId !== null) {
      this.el.branchBanner.hidden = false;
      this.el.branchText.textContent = this.branchBannerText || 'Branching from earlier turn';
    } else {
      this.el.branchBanner.hidden = true;
    }

    // Model trigger chip (quiet Classic `.model-pick` style with ◇ and ▾)
    const targets = this.store.selectedTargets || [];
    if (!targets.length) {
      this.el.modelBtn.innerHTML = `◇ <span class="mname">choose model</span> ▾`;
      this.el.modelBtn.classList.remove('multi');
    } else if (targets.length === 1) {
      const { chipText, titleText } = formatTargetLabel(this.store, targets[0]);
      this.el.modelBtn.innerHTML = `◇ <span class="mname">${esc(chipText)}</span> ▾`;
      this.el.modelBtn.title = titleText;
      this.el.modelBtn.classList.remove('multi');
    } else {
      const first = formatTargetLabel(this.store, targets[0]);
      this.el.modelBtn.innerHTML = `◇ <span class="mname">${esc(first.chipText)}</span> <span class="mmore">+${targets.length - 1}</span> ▾`;
      this.el.modelBtn.title = targets.map(t => formatTargetLabel(this.store, t).titleText).join(' + ');
      this.el.modelBtn.classList.add('multi');
    }

    // Prompt mode selector inside `+` menu + quiet active badge (`▣ pi-orchestrator`) when non-default
    const modes = Array.isArray(this.store.modes) ? this.store.modes : [];
    const curMode = this.store.selectedModeKey || '';
    if (modes.length && !this.compact) {
      this.el.modeWrap.hidden = false;
      const modeSig = modes.map(m => `${m.key}:${m.label}`).join('|');
      if (this.el.modeSelect.dataset.sig !== modeSig) {
        this.el.modeSelect.dataset.sig = modeSig;
        this.el.modeSelect.innerHTML = `<option value="">Default</option>` +
          modes.map(m => `<option value="${esc(m.key)}">${esc(m.label || m.key)}</option>`).join('');
      }
      if (this.el.modeSelect.value !== curMode) this.el.modeSelect.value = curMode;
    } else {
      this.el.modeWrap.hidden = true;
    }
    if (!this.compact && curMode) {
      const activeMode = modes.find(m => m.key === curMode);
      this.el.modeBadge.hidden = false;
      this.el.modeBadge.textContent = '▣ ' + ((activeMode && activeMode.label) || curMode);
    } else {
      this.el.modeBadge.hidden = true;
    }

    if (this.el.toolsCompact) {
      this.el.toolsCompact.hidden = this.compact || !this.store.activeConvId;
    }
    if (this.el.toolsInspectCtx) {
      this.el.toolsInspectCtx.hidden = this.compact || !this.onInspectContext || !this.store.activeConvId;
    }

    // Thinking depth chip (`∴ high ▾`) + popover checkmarks
    const effort = EFFORT_ORDER.includes(this.store.selectedEffort) ? this.store.selectedEffort : 'normal';
    this.el.effortBtn.textContent = `∴ ${EFFORT_SHORT[effort]} ▾`;
    this.el.effortBtn.title = `Thinking: ${EFFORT_LABELS[effort]} (Shift+Tab)`;
    for (const b of this.el.effortSeg.querySelectorAll('[data-effort]')) {
      const on = b.dataset.effort === effort;
      b.classList.toggle('active', on);
      const chk = b.querySelector('.v2-mini-check');
      if (chk) chk.textContent = on ? '✓' : '';
    }

    // Access / Freedom chip + popover items (honest capability note tucked inside popover!)
    const sup = this._accessSupportForTargets();
    const acc = ACCESS_META[this.store.selectedAccess] ? this.store.selectedAccess : 'full';
    this.el.accessBtn.textContent = `${ACCESS_META[acc].short} ▾`;
    this.el.accessBtn.title = `${ACCESS_META[acc].label} — ${ACCESS_META[acc].desc}`;
    let note = '';
    for (const b of this.el.accessSeg.querySelectorAll('[data-access]')) {
      const mode = b.dataset.access;
      const ok = sup[mode] ? sup[mode].ok : true;
      const on = acc === mode;
      b.disabled = !ok;
      b.classList.toggle('active', on);
      b.title = ok ? ACCESS_META[mode].desc : sup[mode].reason;
      const chk = b.querySelector('.v2-mini-check');
      if (chk) chk.textContent = on ? '✓' : '';
      if (!ok && mode === 'ask') note = sup[mode].reason;
    }
    this.el.capNote.hidden = !note;
    if (note) {
      const liveBtn = this.onOpenLiveTerminal
        ? ` <button type="button" class="text-btn" data-open-live-term>Open own screen →</button>`
        : '';
      this.el.capNote.innerHTML = `${esc(note)}${liveBtn}`;
    } else {
      this.el.capNote.innerHTML = '';
    }

    // Quiet clickable center context-window meter (`291K/512K (57%) · +18K · 97% cached`)
    if (this.el.usageMeter) {
      const u = this._computeUsageInfo();
      this.el.usageMeter.textContent = u.text;
      this.el.usageMeter.title = u.title || 'Click to inspect context window';
      this.el.usageMeter.hidden = !u.text;
      this.el.usageMeter.classList.toggle('warn', !!u.warn);
      this.el.usageMeter.classList.toggle('is-clickable', Boolean(u.clickable && this.onInspectContext));
    }

    // Busy state: Steer (when supported by active harness) vs Queue next. When the
    // Bottom Live Strip is mounted directly above the composer, its `abort` button
    // owns stopping the run so the right-hand send row stays uncluttered.
    const busy = !this.compact && this.store.isActiveBusy();
    const steerInfo = busy && this.branchParentId === null && typeof this.store.getActiveSteerCapability === 'function'
      ? this.store.getActiveSteerCapability()
      : { supported: false, reason: '' };
    const canSteer = Boolean(steerInfo.supported);
    this.el.stopBtn.hidden = !busy || this.hasLiveStrip;
    if (this.el.queueBtn) {
      this.el.queueBtn.hidden = !canSteer;
      this.el.queueBtn.disabled = this.submitting || !targets.length;
    }
    this.el.sendBtn.textContent = this.submitting
      ? 'Sending…'
      : canSteer
        ? 'Steer'
        : busy && this.branchParentId === null
          ? 'Queue'
          : this.branchParentId !== null
            ? 'Branch'
            : targets.length > 1
              ? `send ×${targets.length}`
              : 'send';
    this.el.sendBtn.title = canSteer
      ? 'Send into the running turn now'
      : (busy && this.branchParentId === null)
        ? (steerInfo.reason || 'Queue below the active reply — will run next')
        : '';
    this.el.sendBtn.disabled = this.submitting || !targets.length;
  }

  async submit({ forceQueue = false } = {}) {
    if (this.submitting) return;
    const text = this.el.input.value.trim();
    if (!text && !this.parts.length && !this.images.length) return;

    const compactMatch = /^\/compact(?:\s+([\s\S]+))?$/i.exec(text);
    if (compactMatch && this.store.activeConvId) {
      this.submitting = true;
      this.sync();
      try {
        const target = (this.store.selectedTargets && this.store.selectedTargets[0]) || null;
        await api(`/api/v2/conversations/${encodeURIComponent(this.store.activeConvId)}/compact`, {
          method: 'POST',
          body: { target, instructions: (compactMatch[1] || '').trim() },
        });
        this.el.input.value = '';
        this.el.input.dispatchEvent(new Event('input', { bubbles: true }));
        this._autoGrow();
        this.onToast('Compacting conversation into a crisp summary…');
      } catch (e) {
        this.onToast(e.message || 'Could not compact conversation.');
      } finally {
        this.submitting = false;
        this.sync();
      }
      return;
    }

    const targets = (this.store.selectedTargets || []).map(t => ({
      ...t,
      effort: this.store.selectedEffort,
    }));
    if (!targets.length) {
      this.onToast('Pick at least one AI model first.');
      return;
    }

    this.submitting = true;
    this.sync();

    try {
      let convId = this.store.activeConvId;
      const forceNew = this.allowDestinationToggle && this.askDestMode === 'new';
      if (!convId || forceNew) {
        const cwd = this._currentCwd();
        const proj = this.store.projects.find(p => p.path === cwd);
        const created = await api('/api/v2/conversations', {
          method: 'POST',
          body: {
            title: text.slice(0, 64) || 'New conversation',
            cwd,
            projectId: proj ? proj.id : (this.store.selectedProjectId || ''),
            modeKey: this.store.selectedModeKey || '',
          },
        });
        convId = created.conversation.id;
        await this.store.openConversation(convId);
      }

      const busy = !this.compact && this.store.isActiveBusy();
      const wantSteer = !forceQueue
        && busy
        && this.branchParentId === null
        && typeof this.store.canSteerActiveRun === 'function'
        && this.store.canSteerActiveRun();
      const idempotencyKey = 'send_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
      const payload = {
        idempotencyKey,
        text,
        parts: this.parts,
        images: this.images.map(i => ({ label: i.label, mimeType: i.mimeType, data: i.data })),
        accessMode: this.store.selectedAccess,
        modeKey: this.store.selectedModeKey || '',
        targets,
        ...(this.branchParentId !== null
          ? { parentId: this.branchParentId, intent: 'branch' }
          : wantSteer
            ? { intent: 'steer' }
            : {}),
      };

      const res = await api(`/api/v2/conversations/${encodeURIComponent(convId)}/send`, {
        method: 'POST',
        body: payload,
      });

      this.el.input.value = '';
      this.el.input.dispatchEvent(new Event('input', { bubbles: true }));
      this._autoGrow();
      if (isTouchKeyboardDevice() && !isEinkDevice()) {
        try { this.el.input.blur(); } catch {}
      }
      this._closeSnippets({ silent: true });
      this._closeMention();
      this.snippetStops = false;
      this.parts = [];
      this.images = [];
      this.branchParentId = null;
      this.branchBannerText = '';

      if (res.steered) {
        this.onToast('Sent into the running turn.');
      } else if (res.queued) {
        const subs = typeof this.store.getActiveRunningSubagents === 'function'
          ? this.store.getActiveRunningSubagents()
          : [];
        this.onToast(subs.length
          ? 'Waiting on subagent — queued to run next.'
          : 'Queued below the active reply — will run next.');
      }
      await this.store.loadConversations();
      this.onSubmitted(res, convId);
    } catch (e) {
      this.onToast(e.message || 'Could not send message.');
    } finally {
      this.submitting = false;
      this.sync();
    }
  }
}
