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

// Detect `@...` file/folder trigger immediately before a collapsed caret.
// Supports long paths (up to 300 chars), punctuation boundaries, and quoted
// paths with spaces (`@"my folder/file.js`), while ignoring emails (`a@b.com`).
export function mentionQueryAt(value, selectionStart, selectionEnd = selectionStart) {
  if (selectionStart !== selectionEnd) return null;
  const before = String(value || '').slice(0, selectionStart);
  const qm = /(?:^|[\s(\["'«—,])@("[^"\n@]{0,300}"?)$/.exec(before);
  if (qm) {
    const raw = qm[1];
    const query = raw.replace(/^"/, '').replace(/"$/, '');
    return { start: selectionStart - raw.length - 1, end: selectionStart, query, quoted: true };
  }
  const m = /(?:^|[\s(\["'«—,])@([^\s@]{0,300})$/.exec(before);
  if (!m) return null;
  const query = m[1];
  return { start: selectionStart - query.length - 1, end: selectionStart, query, quoted: false };
}

export function formatMentionPathToken(relPath, isDir = false) {
  let p = String(relPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (isDir && p) p += '/';
  if (!p) return '@';
  return /[\s"\\]/.test(p) ? `@"${p.replace(/"/g, '')}` : `@${p}`;
}

export function renderHighlightedSlice(text, hlIndices, sliceOffset = 0) {
  const s = String(text || '');
  if (!s) return '';
  if (!Array.isArray(hlIndices) || !hlIndices.length) return esc(s);
  const hitSet = new Set();
  for (const idx of hlIndices) {
    const local = idx - sliceOffset;
    if (local >= 0 && local < s.length) hitSet.add(local);
  }
  if (!hitSet.size) return esc(s);
  let out = '';
  let i = 0;
  while (i < s.length) {
    if (hitSet.has(i)) {
      let j = i + 1;
      while (j < s.length && hitSet.has(j)) j++;
      out += `<mark class="mention-hl">${esc(s.slice(i, j))}</mark>`;
      i = j;
    } else {
      let j = i + 1;
      while (j < s.length && !hitSet.has(j)) j++;
      out += esc(s.slice(i, j));
      i = j;
    }
  }
  return out;
}

function fmtCompactTokens(tok) {
  const n = Number(tok) || 0;
  if (n <= 0) return '';
  if (n >= 100000) return `~${Math.round(n / 1000)}K`;
  if (n >= 10000) return `~${Math.round(n / 1000)}K`;
  if (n >= 1000) return `~${(n / 1000).toFixed(1).replace(/\.0$/, '')}K`;
  return `~${n}`;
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
    onOpenGoalModal = null,
    onOpenComputeGraphModal = null,
    onOpenComputeGraphStudio = null,
    wireSpeech = null,
    getSpeechTarget = null,
    onBeforeSubmit = null,
    getSnippetTrigger = null,
    onOpenSnippetForm = null,
    initialParts = [],
    allowDestinationToggle = false,
    hasLiveStrip = false,
    onFork = null,
    onRequestTuck = null,
    onRequestExpand = null,
    onMetaChange = null,
    getAutoTuck = null,
    onToggleAutoTuck = null,
  } = {}) {
    this.hostEl = hostEl;
    this.store = store;
    this.compact = compact;
    this.hasLiveStrip = !!hasLiveStrip;
    this.onFork = typeof onFork === 'function' ? onFork : null;
    this.onRequestTuck = typeof onRequestTuck === 'function' ? onRequestTuck : null;
    this.onRequestExpand = typeof onRequestExpand === 'function' ? onRequestExpand : null;
    this.onMetaChange = typeof onMetaChange === 'function' ? onMetaChange : null;
    this.getAutoTuck = typeof getAutoTuck === 'function' ? getAutoTuck : null;
    this.onToggleAutoTuck = typeof onToggleAutoTuck === 'function' ? onToggleAutoTuck : null;
    this._lastUsageInfo = { text: '', shortText: '', title: '', warn: false, clickable: false };
    this._boxResizeObserver = null;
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
    this.onOpenGoalModal = onOpenGoalModal;
    this.onOpenComputeGraphModal = onOpenComputeGraphModal;
    this.onOpenComputeGraphStudio = onOpenComputeGraphStudio;
    this.wireSpeech = wireSpeech;
    this.getSpeechTarget = typeof getSpeechTarget === 'function' ? getSpeechTarget : null;
    this.onBeforeSubmit = typeof onBeforeSubmit === 'function' ? onBeforeSubmit : null;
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
    this.mentionRows = [];
    this.mentionData = null;
    this.mentionSel = 0;
    this.mentionQuery = '';
    this.mentionRange = null;
    this.mentionDir = undefined;
    this.mentionFilter = '';
    this._mentionSeq = 0;
    this._mentionTimer = null;
    this._mentionAbort = null;
    this._mentionCache = new Map();
    this._mentionPending = new Set();
    this._mentionCancelled = new Set();
    this._mentionPickedCount = 0;
    this._mentionJustToggled = false;
    this._mentionLoading = false;
    this._mentionBatchBusy = false;
    this._suppressMentionInput = false;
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
        ${!this.compact && this.onRequestTuck ? `
          <div class="v2-composer-handle" data-composer-handle title="Click or drag down to tuck prompt box while reading">
            <span class="v2-composer-grab" aria-hidden="true"></span>
            <button type="button" class="v2-composer-tuck-btn" data-composer-tuck aria-label="Hide prompt box while reading" title="Hide prompt box while reading">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>
            </button>
          </div>
        ` : ''}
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
                <button type="button" data-attach-btn title="Attach an image or file">Attach file / image</button>
                <button type="button" data-tools-snippets title="Insert a saved snippet (;; or Alt+;)">Snippets</button>
                <button type="button" data-tools-goal hidden title="Start an autonomous goal (/goal)">◎ Start a goal…</button>
                <button type="button" data-tools-cg-studio hidden title="Open Compute Graph Studio (/graph open)">❖ Compute Graph Studio</button>
                <button type="button" data-tools-cg hidden title="Build a verified artifact with Compute Graph (/graph)">❖ New Compute Graph…</button>
                <button type="button" data-tools-tree hidden title="Open the conversation tree (Shift+T)">Conversation tree</button>
                <button type="button" data-tools-files hidden title="Browse workspace files beside chat (Ctrl+B)">Workspace files</button>
                <button type="button" data-tools-diff hidden title="Inspect git changes">Git diff</button>
                <button type="button" data-tools-compact hidden title="Summarize older messages (/compact)">Compact conversation</button>
                <button type="button" data-tools-autotuck hidden title="Automatically tuck the prompt box into a corner pill while reading">Auto-tuck prompt while reading</button>
                <button type="button" data-tools-live-term hidden title="Open this agent’s interactive screen inside Chattering">Continue in agent’s own screen</button>
              </div>
            </details>
            <input type="file" multiple hidden data-file-input />
            <button type="button" class="agent-mic v2-mic-btn" data-mic-btn hidden title="Start / stop dictation" aria-label="Start dictation" aria-pressed="false">
              <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="3" width="8" height="12" rx="4"></rect><path d="M5 11v1a7 7 0 0 0 14 0v-1M12 19v3M8 22h8"></path></svg>
            </button>
            <button type="button" class="v2-mode-badge" data-mode-badge hidden title="Active prompt mode — click to change"></button>
          </div>

          <button type="button" class="v2-ctxmeter" data-usage-meter hidden title="Click to open Trace Studio (sections, context growth, and exact provider wire payload)"></button>

          <div class="compose-right">
            <button type="button" class="v2-dial-chip v2-target-chip" data-target-btn hidden title="Execution target"></button>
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

        <div class="v2-mini-pop v2-target-pop" data-target-pop hidden role="menu" aria-label="Execution target">
          <div class="v2-mini-pop-hdr">Run on</div>
          <div class="v2-mini-pop-list" data-target-seg></div>
          <div class="v2-target-cwd" data-target-cwd-wrap hidden>
            <label class="v2-target-cwd-lbl">Remote folder</label>
            <input type="text" class="v2-target-cwd-in" data-target-cwd placeholder="/path/on/node" spellcheck="false" />
          </div>
          <div class="v2-mini-pop-foot" data-target-foot></div>
        </div>

        <div class="picker-popover" data-picker hidden>
          <div class="picker-hdr">
            <input type="search" class="picker-search" data-picker-search placeholder="Filter AI agents or models…" />
            <div class="picker-hint">Click one model — or check 2+ boxes to compare side by side.</div>
          </div>
          <div class="picker-list" data-picker-list></div>
        </div>
        <div class="mention-popover" data-mention hidden role="listbox" aria-label="Workspace files and folders"></div>
        <div class="snippet-popover" data-snippet hidden role="listbox" aria-label="Snippets"></div>
      </div>
    `;

    this.el = {
      box: this.hostEl.querySelector('[data-composer-box]'),
      composerHandle: this.hostEl.querySelector('[data-composer-handle]'),
      composerTuckBtn: this.hostEl.querySelector('[data-composer-tuck]'),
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
      toolsGoal: this.hostEl.querySelector('[data-tools-goal]'),
      toolsCgStudio: this.hostEl.querySelector('[data-tools-cg-studio]'),
      toolsCg: this.hostEl.querySelector('[data-tools-cg]'),
      toolsTree: this.hostEl.querySelector('[data-tools-tree]'),
      toolsFiles: this.hostEl.querySelector('[data-tools-files]'),
      toolsDiff: this.hostEl.querySelector('[data-tools-diff]'),
      toolsCompact: this.hostEl.querySelector('[data-tools-compact]'),
      toolsAutoTuck: this.hostEl.querySelector('[data-tools-autotuck]'),
      toolsLiveTerm: this.hostEl.querySelector('[data-tools-live-term]'),
      fileInput: this.hostEl.querySelector('[data-file-input]'),
      micBtn: this.hostEl.querySelector('[data-mic-btn]'),
      usageMeter: this.hostEl.querySelector('[data-usage-meter]'),
      targetBtn: this.hostEl.querySelector('[data-target-btn]'),
      targetPop: this.hostEl.querySelector('[data-target-pop]'),
      targetSeg: this.hostEl.querySelector('[data-target-seg]'),
      targetCwdWrap: this.hostEl.querySelector('[data-target-cwd-wrap]'),
      targetCwd: this.hostEl.querySelector('[data-target-cwd]'),
      targetFoot: this.hostEl.querySelector('[data-target-foot]'),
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
    if (this.el.targetPop) this.el.targetPop.hidden = which !== 'target';
    if (which) {
      if (this.el.toolsDetails) this.el.toolsDetails.open = false;
      this._closeMention();
      this._closeSnippets({ silent: true });
    }
    if (which === 'picker') {
      this._renderPicker();
      if (!isTouchKeyboardDevice()) this.el.pickerSearch.focus();
    } else if (which === 'target') {
      this._renderTargetPop();
      if (typeof this.store.refreshRemoteNodes === 'function') {
        this.store.refreshRemoteNodes().catch(() => {});
      }
    }
  }

  closeTransient() {
    if (this.openPop) { this._setOpenPop(null); return true; }
    if (this.el.toolsDetails && this.el.toolsDetails.open) { this.el.toolsDetails.open = false; return true; }
    if (this.mentionOpen) { this._finishMention({ stripTrigger: this._mentionPickedCount > 0 }); return true; }
    if (this.snippetOpen) { this._closeSnippets({ silent: true }); return true; }
    return false;
  }

  _bindEvents() {
    this._onDocClick = e => {
      const pathNodes = typeof e.composedPath === 'function' ? e.composedPath() : null;
      const insideBox = pathNodes ? pathNodes.includes(this.el.box) : this.el.box.contains(e.target);
      if (this.openPop && !insideBox) {
        this._setOpenPop(null);
      }
      if (this.el.toolsDetails && this.el.toolsDetails.open && !this.el.toolsDetails.contains(e.target)) {
        this.el.toolsDetails.open = false;
      }
      if (this.mentionOpen && !insideBox && (!e.target || e.target.isConnected)) {
        this._finishMention({ stripTrigger: this._mentionPickedCount > 0 });
      }
      if (this.snippetOpen && !insideBox) {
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

    if (this.el.targetBtn) {
      this.el.targetBtn.addEventListener('click', e => {
        e.stopPropagation();
        this._setOpenPop(this.openPop === 'target' ? null : 'target');
      });
    }

    if (this.el.targetSeg) {
      this.el.targetSeg.addEventListener('click', async e => {
        const btn = e.target.closest('[data-exec-kind]');
        if (!btn || btn.disabled) return;
        const kind = btn.dataset.execKind;
        if (kind === 'local') {
          await this.store.setExecutionTarget({ kind: 'local' });
          this._reconcileAccessForTargets();
          this._setOpenPop(null);
          this.sync();
          return;
        }
        if (kind === 'remote-node') {
          const nodeId = btn.dataset.execNode || '';
          const node = (this.store.remoteNodes || []).find(n => n && n.id === nodeId);
          const cur = this.store.selectedExecutionTarget || { kind: 'local' };
          let cwd = cur.kind === 'remote-node' && cur.nodeId === nodeId ? (cur.cwd || '') : '';
          const dirs = node && (Array.isArray(node.allowedDirsMeta) ? node.allowedDirsMeta : node.allowedDirs);
          if (!cwd && Array.isArray(dirs) && dirs.length) {
            cwd = dirs[0];
          }
          await this.store.setExecutionTarget({ kind: 'remote-node', nodeId, ...(cwd ? { cwd } : {}) });
          this._reconcileAccessForTargets();
          this._renderTargetPop();
          this.sync();
        }
      });
    }

    if (this.el.targetCwd) {
      const commitCwd = async () => {
        const cur = this.store.selectedExecutionTarget || { kind: 'local' };
        if (cur.kind !== 'remote-node' || !cur.nodeId) return;
        const nextCwd = this.el.targetCwd.value.trim();
        if ((cur.cwd || '') === nextCwd) return;
        await this.store.setExecutionTarget({
          kind: 'remote-node',
          nodeId: cur.nodeId,
          ...(nextCwd ? { cwd: nextCwd } : {}),
        });
        this.sync();
      };
      this.el.targetCwd.addEventListener('change', commitCwd);
      this.el.targetCwd.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          commitCwd();
          this._setOpenPop(null);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          this._setOpenPop(null);
        }
      });
    }

    this.el.modeBadge.addEventListener('click', e => {
      e.stopPropagation();
      this._setOpenPop(null);
      if (this.el.toolsDetails) this.el.toolsDetails.open = !this.el.toolsDetails.open;
    });

    this.el.pickerSearch.addEventListener('input', () => {
      this.pickerFilter = this.el.pickerSearch.value;
      this._pickerFocusIdx = 0;
      this._renderPicker();
    });

    this.el.pickerSearch.addEventListener('keydown', async e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this._setOpenPop(null);
        this.focus();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') {
        e.preventDefault();
        e.stopPropagation();
        this.onToast('Refreshing models & quotas…');
        await this.store.refreshAgents(true);
        this._renderPicker();
        return;
      }
      const rows = Array.from(this.el.pickerList.querySelectorAll('.picker-model-row'));
      if (!rows.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        const cur = Number.isInteger(this._pickerFocusIdx) ? this._pickerFocusIdx : -1;
        const next = e.key === 'ArrowDown'
          ? (cur + 1) % rows.length
          : (cur <= 0 ? rows.length - 1 : cur - 1);
        this._pickerFocusIdx = next;
        rows.forEach((r, idx) => r.classList.toggle('is-focused', idx === next));
        rows[next].scrollIntoView({ block: 'nearest' });
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        const idx = Number.isInteger(this._pickerFocusIdx) && this._pickerFocusIdx >= 0 && this._pickerFocusIdx < rows.length
          ? this._pickerFocusIdx
          : 0;
        const row = rows[idx];
        if (!row) return;
        const target = {
          agentId: row.dataset.agentId,
          accountId: row.dataset.accountId || 'default',
          modelId: row.dataset.modelId,
          modelLabel: row.dataset.modelLabel,
        };
        if (e.shiftKey) {
          const cur = [...(this.store.selectedTargets || [])];
          const found = cur.findIndex(t => this._sameTarget(t, target));
          if (found >= 0) { if (cur.length > 1) cur.splice(found, 1); }
          else cur.push(target);
          this.store.selectedTargets = cur;
        } else {
          this.store.selectedTargets = [target];
          this._setOpenPop(null);
          this.focus();
        }
        this.store.savePreferences('targets');
        this._reconcileAccessForTargets();
        this.sync();
        if (this.openPop === 'picker') this._renderPicker();
      }
    });

    this.el.pickerList.addEventListener('click', e => {
      const moreBtn = e.target.closest('[data-picker-expand]');
      if (moreBtn) {
        if (!this._expandedGroups) this._expandedGroups = new Set();
        this._expandedGroups.add(moreBtn.dataset.pickerExpand);
        this._renderPicker();
        return;
      }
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

    if (this.onToggleAutoTuck && !this.compact && this.el.toolsAutoTuck) {
      this.el.toolsAutoTuck.hidden = false;
      this.el.toolsAutoTuck.addEventListener('click', () => {
        if (this.el.toolsDetails) this.el.toolsDetails.open = false;
        this.onToggleAutoTuck();
        this.sync();
      });
    }

    if (this.el.composerTuckBtn && this.onRequestTuck) {
      this.el.composerTuckBtn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        this.onRequestTuck({ manual: true });
      });
    }
    if (this.el.composerHandle && this.onRequestTuck) {
      let startY = null;
      this.el.composerHandle.addEventListener('pointerdown', e => {
        if (e.target && e.target.closest && e.target.closest('[data-composer-tuck]')) return;
        startY = e.clientY;
        try { this.el.composerHandle.setPointerCapture(e.pointerId); } catch {}
      });
      this.el.composerHandle.addEventListener('pointerup', e => {
        if (startY === null) return;
        const dy = e.clientY - startY;
        startY = null;
        if (dy > 18 || Math.abs(dy) < 8) {
          this.onRequestTuck({ manual: true });
        }
      });
      this.el.composerHandle.addEventListener('pointercancel', () => { startY = null; });
    }

    if (this.el.box && typeof ResizeObserver !== 'undefined') {
      this._boxResizeObserver = new ResizeObserver(() => this._syncUsageMeterText());
      this._boxResizeObserver.observe(this.el.box);
    }

    if (this.onOpenGoalModal && !this.compact && this.el.toolsGoal) {
      this.el.toolsGoal.hidden = false;
      this.el.toolsGoal.addEventListener('click', () => {
        if (this.el.toolsDetails) this.el.toolsDetails.open = false;
        this.onOpenGoalModal('');
      });
    }

    if (this.onOpenComputeGraphStudio && !this.compact && this.el.toolsCgStudio) {
      this.el.toolsCgStudio.hidden = false;
      this.el.toolsCgStudio.addEventListener('click', () => {
        if (this.el.toolsDetails) this.el.toolsDetails.open = false;
        this.onOpenComputeGraphStudio(null);
      });
    }

    if (this.onOpenComputeGraphModal && !this.compact && this.el.toolsCg) {
      this.el.toolsCg.hidden = false;
      this.el.toolsCg.addEventListener('click', () => {
        if (this.el.toolsDetails) this.el.toolsDetails.open = false;
        this.onOpenComputeGraphModal(String((this.el.input && this.el.input.value) || '').trim());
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
        this.wireSpeech(this.el.input, this.el.micBtn, () => this._autoGrow(), this.getSpeechTarget);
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
      this._emitMeta();
      if (this._suppressMentionInput) return;
      this._mentionJustToggled = false;
      if (this._checkSnippets()) return;
      this._checkMention();
    });

    this.el.input.addEventListener('click', () => {
      if (this.snippetOpen && !this.snippetDetached) this._checkSnippets();
      if (this.mentionOpen) this._checkMention();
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
      if (this.mentionOpen && this._handleMentionKeydown(e)) {
        return;
      }
      if (e.key === 'Escape') {
        if (this.openPop) { this._setOpenPop(null); e.preventDefault(); return; }
        if (this.el.toolsDetails && this.el.toolsDetails.open) { this.el.toolsDetails.open = false; e.preventDefault(); return; }
        if (this.mentionOpen) {
          this._finishMention({ stripTrigger: this._mentionPickedCount > 0 });
          e.preventDefault();
          return;
        }
        if (!this.compact && this.onRequestTuck && this.store.activeConvId && !this.el.input.value.trim()) {
          e.preventDefault();
          this.el.input.blur();
          this.onRequestTuck({ manual: true });
          return;
        }
      }
      if (e.key === 'Tab' && e.shiftKey) {
        e.preventDefault();
        const curIdx = EFFORT_ORDER.indexOf(this.store.selectedEffort);
        this.store.selectedEffort = EFFORT_ORDER[(curIdx + 1) % EFFORT_ORDER.length];
        this.store.savePreferences('effort');
        this.sync();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'm' || e.key === 'M')) {
        const mic = this.el.micBtn;
        if (mic && !mic.hidden && !mic.disabled) {
          e.preventDefault();
          mic.click();
          return;
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        this.submit();
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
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
      const all = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
      if (!all.length) return;
      e.preventDefault();
      this.addDroppedFiles(all);
    });

    this.el.fileInput.addEventListener('change', () => {
      const picked = Array.from(this.el.fileInput.files || []);
      this.el.fileInput.value = '';
      if (picked.length) this.addDroppedFiles(picked);
    });

    this.el.chips.addEventListener('click', e => {
      const inl = e.target.closest('[data-inline-part]');
      if (inl) {
        this.inlinePart(inl.dataset.inlinePart);
        return;
      }
      const rm = e.target.closest('[data-rm-part]');
      if (rm) {
        const partId = rm.dataset.rmPart;
        const removed = this.parts.find(p => p.id === partId);
        if (this._lastAutoChip && this._lastAutoChip.partId === partId) this._lastAutoChip = null;
        this.parts = this.parts.filter(p => p.id !== partId);
        if (removed && typeof removed.onRemove === 'function') {
          try { removed.onRemove(removed); } catch {}
        }
        this._renderChips();
        this.sync();
        if (this.mentionOpen) this._renderMention();
        return;
      }
      const rmImg = e.target.closest('[data-rm-img]');
      if (rmImg) {
        this.images = this.images.filter(i => i.id !== rmImg.dataset.rmImg);
        this._renderChips();
        this.sync();
        if (this.mentionOpen) this._renderMention();
        return;
      }
      const imgInspect = e.target.closest('[data-inspect-img]');
      if (imgInspect && this.onInspectImage) {
        const img = this.images.find(i => i.id === imgInspect.dataset.inspectImg);
        if (img && img.preview) this.onInspectImage({ src: img.preview, label: img.label || 'Image' });
        return;
      }
      const lbl = e.target.closest('[data-inspect-part]');
      if (lbl) {
        const part = this.parts.find(p => p.id === lbl.dataset.inspectPart);
        if (part && typeof part.onClick === 'function') {
          part.onClick(part);
        } else if (part && this.onInspectPart) {
          this.onInspectPart(part);
        }
      }
    });

    this.el.mention.addEventListener('mousedown', e => {
      // Keep focus on the textarea while interacting with folders, breadcrumbs, and checkboxes.
      e.preventDefault();
    });

    this.el.mention.addEventListener('click', e => {
      e.stopPropagation();
      const doneBtn = e.target.closest('[data-mention-done]');
      if (doneBtn) {
        this._finishMention({ stripTrigger: true });
        return;
      }
      const filterBtn = e.target.closest('[data-mention-filter]');
      if (filterBtn) {
        const nextFilter = filterBtn.dataset.mentionFilter || '';
        this.mentionFilter = this.mentionFilter === nextFilter ? '' : nextFilter;
        this.mentionSel = 0;
        this._mentionJustToggled = false;
        this._fetchMention({ immediate: true });
        return;
      }
      const attachModBtn = e.target.closest('[data-mention-attach-modified]');
      if (attachModBtn) {
        this._attachBatchFiles({ modified: true }, { closeAfter: false, label: 'modified files' });
        return;
      }
      const attachPatBtn = e.target.closest('[data-mention-attach-pattern]');
      if (attachPatBtn) {
        const paths = (this.mentionData && Array.isArray(this.mentionData.attachablePaths)) ? this.mentionData.attachablePaths : [];
        if (paths.length) {
          this._attachBatchFiles({ paths }, { closeAfter: false, label: this.mentionQuery || 'matching files' });
        }
        return;
      }
      const attachRecBtn = e.target.closest('[data-mention-attach-dir-recursive]');
      if (attachRecBtn) {
        const dirPath = attachRecBtn.dataset.mentionAttachDirRecursive || '';
        if (dirPath) {
          this._attachBatchFiles({ dir: dirPath, recursive: true }, { closeAfter: false, label: dirPath + '/ (all subfolders)' });
        }
        return;
      }
      const crumbBtn = e.target.closest('[data-mention-crumb]');
      if (crumbBtn) {
        this._navigateToDir(crumbBtn.dataset.mentionCrumb || '');
        return;
      }
      const upBtn = e.target.closest('[data-mention-up]');
      if (upBtn) {
        this._stepUpDir();
        return;
      }
      const cfBtn = e.target.closest('[data-mention-cf]');
      if (cfBtn) {
        this._jumpMentionToContextFinder();
        return;
      }
      const folderAddBtn = e.target.closest('[data-mention-add-dir]');
      if (folderAddBtn) {
        const dirPath = folderAddBtn.dataset.mentionAddDir || '';
        if (dirPath) this._attachBatchFiles({ dir: dirPath }, { closeAfter: false, label: dirPath + '/' });
        return;
      }
      const dirBtn = e.target.closest('[data-mention-dir]');
      if (dirBtn) {
        const dirPath = dirBtn.dataset.mentionDir || '';
        if (e.shiftKey) {
          this._attachBatchFiles({ dir: dirPath }, { closeAfter: true, label: dirPath + '/' });
        } else {
          this._navigateToDir(dirPath);
        }
        return;
      }
      const toggleBtn = e.target.closest('[data-mention-toggle]');
      if (toggleBtn) {
        const p = toggleBtn.dataset.mentionToggle;
        const row = this.mentionRows.find(r => r.kind === 'file' && r.item && r.item.path === p);
        this._toggleAttachFile(row ? row.item : { path: p }, { mode: e.shiftKey ? 'link' : 'full', closeAfter: false, fromKeyboard: false });
        return;
      }
      const linkBtn = e.target.closest('[data-mention-link]');
      if (linkBtn) {
        const p = linkBtn.dataset.mentionLink;
        const row = this.mentionRows.find(r => r.kind === 'file' && r.item && r.item.path === p);
        this._toggleAttachFile(row ? row.item : { path: p }, { mode: 'link', closeAfter: true });
        return;
      }
      const btn = e.target.closest('[data-mention-path]');
      if (!btn) return;
      const p = btn.dataset.mentionPath;
      const row = this.mentionRows.find(r => r.kind === 'file' && r.item && r.item.path === p);
      this._toggleAttachFile(row ? row.item : { path: p }, { mode: e.shiftKey ? 'link' : 'full', closeAfter: true });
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
    if (this._mentionTimer) { clearTimeout(this._mentionTimer); this._mentionTimer = null; }
    if (this._mentionAbort) { try { this._mentionAbort.abort(); } catch {} this._mentionAbort = null; }
    if (this._boxResizeObserver) { try { this._boxResizeObserver.disconnect(); } catch {} this._boxResizeObserver = null; }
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

  async addDroppedFiles(files) {
    const all = Array.from(files || []);
    const imgs = all.filter(looksLikeImageFile);
    const others = all.filter(f => !looksLikeImageFile(f));
    let added = 0;
    if (imgs.length) added += await this.addImageFiles(imgs);
    const MAX_TEXT_BYTES = 512 * 1024;
    for (const file of others) {
      if (file.size > MAX_TEXT_BYTES) {
        this.onToast(`${file.name} is too large to attach inline (>512 KB).`);
        continue;
      }
      try {
        const text = await file.text();
        if (text.includes('\0')) {
          this.onToast(`${file.name} looks like a binary file; attach it via workspace path or screenshot.`);
          continue;
        }
        this.addPart({
          kind: 'file',
          label: file.name,
          path: file.name,
          text,
        });
        added++;
      } catch (err) {
        this.onToast(`Could not read ${file.name}.`);
      }
    }
    if (added) this.sync();
    return added;
  }

  getDraftState() {
    const text = this.el && this.el.input ? String(this.el.input.value || '') : '';
    const keepParts = (this.parts || []).filter(p => p && p.kind !== 'project-memory' && p.kind !== 'context-ref');
    return { text, parts: keepParts };
  }

  setDraftState(draft) {
    const d = draft && typeof draft === 'object' ? draft : { text: '', parts: [] };
    if (this.el && this.el.input) {
      this.el.input.value = String(d.text || '');
      this._autoGrow();
    }
    this.parts = (this.parts || []).filter(p => p && (p.kind === 'project-memory' || p.kind === 'context-ref'));
    if (Array.isArray(d.parts)) {
      for (const p of d.parts) {
        if (p && p.kind !== 'project-memory' && p.kind !== 'context-ref') this.parts.push(p);
      }
    }
    this._renderChips();
    this.sync();
  }

  addPart(part) {
    if (!part) return;
    const id = part.id || ('part_' + Math.random().toString(36).slice(2, 9));
    if (part.kind === 'project-memory') {
      this.parts = this.parts.filter(p => p.kind !== 'project-memory');
    } else {
      const existingIdx = this.parts.findIndex(p => p.id === id);
      if (existingIdx >= 0) {
        const existing = this.parts[existingIdx];
        if (part.kind === 'file' && (existing.mode !== part.mode || part.replace)) {
          this.parts[existingIdx] = { ...part, id };
          this._renderChips();
        }
        return;
      }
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
    if (typeof this.onRequestExpand === 'function') this.onRequestExpand({ reason: 'branch' });
    this.el.input.focus();
  }

  clearBranchMode() {
    this.branchParentId = null;
    this.branchBannerText = '';
    this.sync();
  }

  focus() {
    if (typeof this.onRequestExpand === 'function') this.onRequestExpand({ reason: 'focus' });
    this.el.input.focus();
  }

  _currentCwd() {
    return (this.store.conversation && this.store.conversation.cwd) || this.store.draftCwd || '';
  }

  _currentArea() {
    return (this.store.conversation && this.store.conversation.meta && this.store.conversation.meta.focusArea)
      || this.store.draftArea
      || '';
  }

  _isPathAttached(relPath) {
    if (!relPath) return null;
    const targetId = `file_${relPath}`;
    return (this.parts || []).find(p => p && p.kind === 'file' && (p.path === relPath || p.id === targetId)) || null;
  }

  _attachedFilesSummary() {
    let count = 0;
    let tokens = 0;
    for (const p of this.parts || []) {
      if (!p || p.kind !== 'file') continue;
      count++;
      if (p.mode !== 'link') {
        tokens += Number(p.estTokens) || (p.text ? Math.ceil(p.text.length / 4) : 0);
      }
    }
    return { count, tokens };
  }

  _normalizeMentionResponse(res, fallbackQuery = '') {
    if (res && !Array.isArray(res) && Array.isArray(res.items)) {
      return res;
    }
    const rawFiles = Array.isArray(res) ? res : (res && Array.isArray(res.files) ? res.files : []);
    const cwd = this._currentCwd();
    const rootName = cwd ? cwd.split('/').filter(Boolean).pop() : 'workspace';
    const items = rawFiles.map(f => {
      const p = String((f && f.path) || '');
      const idx = p.lastIndexOf('/');
      return {
        type: f && f.type === 'dir' ? 'dir' : 'file',
        path: p,
        name: (f && f.name) || (idx >= 0 ? p.slice(idx + 1) : p),
        dir: idx >= 0 ? p.slice(0, idx) : '',
        inArea: Boolean(f && f.inArea),
        inCwd: Boolean(f && f.inCwd),
        size: f && typeof f.size === 'number' ? f.size : undefined,
        estTokens: f && typeof f.estTokens === 'number' ? f.estTokens : (f && typeof f.size === 'number' ? Math.ceil(f.size / 4) : undefined),
        gitStatus: (f && f.gitStatus) || '',
        noisy: Boolean(f && f.noisy),
        binary: Boolean(f && f.binary),
        hl: Array.isArray(f && f.hl) ? f.hl : [],
      };
    });
    return {
      mode: fallbackQuery ? 'search' : 'browse',
      root: cwd,
      rootName,
      cwdRel: '',
      dir: '',
      parentDir: null,
      query: fallbackQuery,
      filter: this.mentionFilter || '',
      modifiedCount: 0,
      items,
      subItems: [],
      totalCount: items.length,
      truncated: false,
      files: items.filter(x => x.type === 'file'),
    };
  }

  _buildMentionRows(data) {
    const rows = [];
    const d = data || { mode: 'browse', dir: '', parentDir: null, items: [], subItems: [] };
    if (d.mode === 'browse' && d.parentDir !== null && d.filter !== 'modified') {
      rows.push({ kind: 'up', parentDir: d.parentDir, rootName: d.rootName || 'root' });
    }
    for (const item of d.items || []) {
      rows.push({ kind: item.type === 'dir' ? 'dir' : 'file', item, section: 'primary' });
    }
    for (const item of d.subItems || []) {
      rows.push({ kind: item.type === 'dir' ? 'dir' : 'file', item, section: 'sub' });
    }
    if (this.onOpenContext) {
      rows.push({ kind: 'cf' });
    }
    return rows;
  }

  _checkMention() {
    const ta = this.el.input;
    const hit = mentionQueryAt(ta.value, ta.selectionStart || 0, ta.selectionEnd || 0);
    if (!hit) {
      this._closeMention();
      return;
    }
    const prevQuery = this.mentionQuery;
    const wasOpen = this.mentionOpen;
    this.mentionRange = { start: hit.start, end: hit.end };
    this.mentionQuery = hit.query;
    // Typing into the query clears any explicit root-crumb override unless query is still empty.
    if (hit.query) this.mentionDir = undefined;
    if (!wasOpen) {
      this._mentionPickedCount = 0;
      this._mentionJustToggled = false;
      this.mentionFilter = '';
    }
    const immediate = !wasOpen || hit.query === '' || hit.query.endsWith('/') || prevQuery.endsWith('/');
    this._fetchMention({ immediate });
  }

  _fetchMention({ immediate = false } = {}) {
    if (this._mentionTimer) {
      clearTimeout(this._mentionTimer);
      this._mentionTimer = null;
    }
    const cwd = this._currentCwd();
    const query = this.mentionQuery || '';
    const area = this._currentArea();
    const filter = this.mentionFilter || '';
    const explicitDir = !query && this.mentionDir !== undefined ? this.mentionDir : undefined;

    if (!cwd) {
      const empty = this._normalizeMentionResponse({ items: [] }, query);
      this.mentionData = empty;
      this.mentionItems = [];
      this.mentionRows = this._buildMentionRows(empty);
      if (!this.mentionRows.length) { this._closeMention(); return; }
      this.mentionSel = 0;
      this.mentionOpen = true;
      this.el.mention.hidden = false;
      this._renderMention();
      return;
    }

    const cacheKey = `${cwd}|${area}|${filter}|${explicitDir === undefined ? '~' : explicitDir}|${query}`;
    const cached = this._mentionCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 5000) {
      this._applyMentionData(cached.data);
      return;
    }

    const run = async () => {
      const seq = ++this._mentionSeq;
      if (this._mentionAbort) {
        try { this._mentionAbort.abort(); } catch {}
      }
      const ctl = typeof AbortController === 'function' ? new AbortController() : null;
      this._mentionAbort = ctl;

      // Keep existing popover visible while fetching so fast typing never flickers.
      if (this.mentionOpen) {
        this._mentionLoading = true;
      }

      try {
        const qs = new URLSearchParams({ cwd, q: query, scope: 'repo', rich: '1', limit: '60' });
        if (area) qs.set('area', area);
        if (filter) qs.set('filter', filter);
        if (explicitDir !== undefined) qs.set('dir', explicitDir);
        const res = await api(`/api/v2/files/search?${qs.toString()}`, ctl ? { signal: ctl.signal } : {});
        if (seq !== this._mentionSeq) return;
        const data = this._normalizeMentionResponse(res, query);
        this._mentionCache.set(cacheKey, { at: Date.now(), data });
        if (this._mentionCache.size > 60) {
          this._mentionCache.delete(this._mentionCache.keys().next().value);
        }
        this._mentionLoading = false;
        this._applyMentionData(data);
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        if (seq !== this._mentionSeq) return;
        this._mentionLoading = false;
        const fallback = this._normalizeMentionResponse({ items: [] }, query);
        this._applyMentionData(fallback);
      }
    };

    if (immediate) {
      run();
    } else {
      this._mentionTimer = setTimeout(() => {
        this._mentionTimer = null;
        run();
      }, 35);
    }
  }

  _applyMentionData(data) {
    this.mentionData = data;
    this.mentionItems = [...(data.items || []), ...(data.subItems || [])];
    this.mentionRows = this._buildMentionRows(data);
    // Keep popover open while user is typing a query or browsing, even if 0 matches (so typos don't abruptly dismiss it).
    if (!this.mentionRows.length && !this.mentionQuery && !this.mentionFilter && !this.onOpenContext) {
      this._closeMention();
      return;
    }
    // Default highlight to the first real file/folder rather than '..' when children exist.
    const firstNonUp = this.mentionRows.findIndex(r => r.kind !== 'up' && r.kind !== 'cf');
    this.mentionSel = firstNonUp >= 0 ? firstNonUp : 0;
    this.mentionOpen = true;
    this.el.mention.hidden = false;
    this._renderMention();
  }

  _setMentionTokenInTextarea(newToken, { dir = undefined } = {}) {
    const ta = this.el.input;
    if (!ta || !this.mentionRange) return;
    const start = this.mentionRange.start;
    const end = this.mentionRange.end;
    this._suppressMentionInput = true;
    try {
      this._replaceRange(ta, [start, end], newToken);
      const nextEnd = start + newToken.length;
      try { ta.setSelectionRange(nextEnd, nextEnd); } catch {}
      this.mentionRange = { start, end: nextEnd };
      const rawAfterAt = newToken.startsWith('@') ? newToken.slice(1) : newToken;
      this.mentionQuery = rawAfterAt.replace(/^"/, '').replace(/"$/, '');
      this.mentionDir = dir;
      this._autoGrow();
    } finally {
      this._suppressMentionInput = false;
    }
    this._fetchMention({ immediate: true });
  }

  _navigateToDir(relDir) {
    const norm = String(relDir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    this.mentionFilter = '';
    this._mentionJustToggled = false;
    if (!norm) {
      this._setMentionTokenInTextarea('@', { dir: '' });
    } else {
      this._setMentionTokenInTextarea(formatMentionPathToken(norm, true), { dir: undefined });
    }
  }

  _stepUpDir() {
    const curDir = this.mentionData && typeof this.mentionData.dir === 'string' ? this.mentionData.dir : '';
    if (!curDir) {
      if (this.mentionQuery) this._setMentionTokenInTextarea('@', { dir: '' });
      return;
    }
    const idx = curDir.lastIndexOf('/');
    const parent = idx > 0 ? curDir.slice(0, idx) : '';
    this._navigateToDir(parent);
  }

  _handleMentionKeydown(e) {
    const rows = this.mentionRows || [];
    const total = rows.length;
    const ta = this.el.input;
    const atEnd = Boolean(
      ta && this.mentionRange
      && ta.selectionStart === ta.selectionEnd
      && ta.selectionStart === this.mentionRange.end
    );

    const isCtrlN = e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'n';
    const isCtrlP = e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'p';
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp' || isCtrlN || isCtrlP) && total > 0) {
      e.preventDefault();
      this._mentionJustToggled = false;
      const step = (e.key === 'ArrowDown' || isCtrlN) ? 1 : -1;
      this.mentionSel = ((this.mentionSel || 0) + step + total) % total;
      this._renderMention();
      return true;
    }

    // Space right after Tab-toggling a file (at bare `@` or `@dir/`) finishes picking cleanly.
    if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey && this._mentionJustToggled && this._mentionPickedCount > 0) {
      const q = this.mentionQuery || '';
      if (!q || q.endsWith('/')) {
        e.preventDefault();
        this._finishMention({ stripTrigger: true });
        return true;
      }
    }

    // Backspace on trailing `/` pops the whole folder segment (`@v2/ui/` → `@v2/`).
    if (e.key === 'Backspace' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && atEnd) {
      const q = this.mentionQuery || '';
      if (q.endsWith('/')) {
        e.preventDefault();
        this._stepUpDir();
        return true;
      }
    }

    // ArrowRight at end of `@query` descends into the highlighted folder.
    if (e.key === 'ArrowRight' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && atEnd && total > 0) {
      const row = rows[Math.max(0, Math.min(this.mentionSel || 0, total - 1))];
      if (row && row.kind === 'dir') {
        e.preventDefault();
        this._navigateToDir(row.item.path);
        return true;
      }
    }

    // ArrowLeft at end of empty-tail browse (`@v2/ui/` or default subdir) steps up a folder.
    if (e.key === 'ArrowLeft' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && atEnd) {
      const q = this.mentionQuery || '';
      if ((!q || q.endsWith('/')) && this.mentionData && this.mentionData.parentDir !== null && this.mentionFilter !== 'modified') {
        e.preventDefault();
        this._stepUpDir();
        return true;
      }
    }

    if ((e.key === 'Enter' || e.key === 'Tab') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      if (!total) return true;
      const idx = Math.max(0, Math.min(this.mentionSel || 0, total - 1));
      const row = rows[idx];
      if (!row) return true;

      if (row.kind === 'up') {
        this._stepUpDir();
        return true;
      }
      if (row.kind === 'cf') {
        this._jumpMentionToContextFinder();
        return true;
      }
      if (row.kind === 'dir') {
        if (e.key === 'Enter' && e.shiftKey) {
          this._attachBatchFiles({ dir: row.item.path }, { closeAfter: true, label: row.item.path + '/' });
        } else {
          this._navigateToDir(row.item.path);
        }
        return true;
      }
      if (row.kind === 'file') {
        const mode = e.shiftKey ? 'link' : 'full';
        if (e.key === 'Tab') {
          this._toggleAttachFile(row.item, { mode, closeAfter: false, fromKeyboard: true });
        } else {
          this._toggleAttachFile(row.item, { mode, closeAfter: true, fromKeyboard: true });
        }
        return true;
      }
      return true;
    }

    return false;
  }

  _renderMention() {
    if (!this.mentionOpen) return;
    const data = this.mentionData || { mode: 'browse', rootName: 'workspace', dir: '', parentDir: null, modifiedCount: 0, items: [], subItems: [] };
    const rows = this.mentionRows || [];
    const showPathDir = data.mode === 'search' || data.mode === 'modified' || data.mode === 'pattern';

    // 1. Header: clickable breadcrumbs + Modified filter pill + live attached counter & Done
    const crumbs = [];
    const rootName = data.rootName || 'workspace';
    if (data.mode === 'modified') {
      crumbs.push(`<button type="button" class="mention-crumb" data-mention-crumb="" title="Browse files in ${esc(rootName)}">${esc(rootName)}</button>`);
      crumbs.push(`<span class="mention-crumb-sep">/</span><span class="mention-crumb-label">modified</span>`);
    } else if (data.mode === 'pattern') {
      crumbs.push(`<button type="button" class="mention-crumb" data-mention-crumb="" title="Browse root folder">${esc(rootName)}</button>`);
      if (data.dir) {
        let acc = '';
        for (const seg of data.dir.split('/').filter(Boolean)) {
          acc = acc ? `${acc}/${seg}` : seg;
          crumbs.push(`<span class="mention-crumb-sep">/</span><button type="button" class="mention-crumb" data-mention-crumb="${esc(acc)}">${esc(seg)}</button>`);
        }
      }
      crumbs.push(`<span class="mention-crumb-sep">·</span><span class="mention-crumb-label">${esc(data.patternKind || 'pattern')}</span>`);
    } else if (data.mode === 'search') {
      crumbs.push(`<button type="button" class="mention-crumb" data-mention-crumb="" title="Browse root folder">${esc(rootName)}</button>`);
      crumbs.push(`<span class="mention-crumb-sep">·</span><span class="mention-crumb-label">search</span>`);
    } else {
      const segs = data.dir ? data.dir.split('/').filter(Boolean) : [];
      crumbs.push(`<button type="button" class="mention-crumb ${segs.length === 0 ? 'is-here' : ''}" data-mention-crumb="" title="Jump to ${esc(rootName)}">${esc(rootName)}</button>`);
      let acc = '';
      segs.forEach((seg, i) => {
        acc = acc ? `${acc}/${seg}` : seg;
        const isLast = i === segs.length - 1;
        crumbs.push(`<span class="mention-crumb-sep">/</span><button type="button" class="mention-crumb ${isLast ? 'is-here' : ''}" data-mention-crumb="${esc(acc)}">${esc(seg)}</button>`);
      });
    }

    const attached = this._attachedFilesSummary();
    const hdrActions = [];
    if (data.mode === 'pattern' && data.attachableCount > 0 && !this._mentionBatchBusy) {
      hdrActions.push(`<button type="button" class="mention-pill mention-pill-add" data-mention-attach-pattern="1" title="Attach all ${data.attachableCount} matching coding files">+ all (${data.attachableCount})</button>`);
    } else if (data.mode === 'browse' && data.dir && data.dirTotalCodeCount > 0 && !this._mentionBatchBusy) {
      hdrActions.push(`<button type="button" class="mention-pill mention-pill-add" data-mention-attach-dir-recursive="${esc(data.dir)}" title="Attach all ${data.dirTotalCodeCount} coding files in ${esc(data.dir)}/ including subfolders">+ all (${data.dirTotalCodeCount})</button>`);
    }
    if (data.modifiedCount > 0 && data.mode !== 'pattern') {
      const modOn = data.mode === 'modified';
      hdrActions.push(`<button type="button" class="mention-pill ${modOn ? 'active' : ''}" data-mention-filter="modified" title="Show git-modified files">Modified (${data.modifiedCount})</button>`);
      if (modOn && (data.items || []).length > 0 && !this._mentionBatchBusy) {
        hdrActions.push(`<button type="button" class="mention-pill mention-pill-add" data-mention-attach-modified="1" title="Attach all modified coding files to context">+ all</button>`);
      }
    }
    if (attached.count > 0) {
      const tokStr = attached.tokens > 0 ? ` · ${fmtCompactTokens(attached.tokens)}` : '';
      hdrActions.push(`<span class="mention-attached-sum" title="${attached.count} file(s) attached to this message">${attached.count} file${attached.count === 1 ? '' : 's'}${tokStr}</span>`);
      hdrActions.push(`<button type="button" class="mention-done-btn" data-mention-done="1" title="Finish attaching files (Esc)">Done</button>`);
    }

    const hdrHtml = `
      <div class="mention-hdr">
        <div class="mention-crumbs">${crumbs.join('')}</div>
        <div class="mention-hdr-acts">${hdrActions.join('')}</div>
      </div>
    `;

    // 2. Scrollable rows
    const listParts = [];
    let renderedSubHeader = false;
    let cfHtml = '';

    rows.forEach((row, i) => {
      const active = i === this.mentionSel;

      if (row.kind === 'cf') {
        const qLabel = this.mentionQuery ? ` “${esc(this.mentionQuery)}”` : '';
        cfHtml = `
          <button type="button" class="mention-item mention-cf-jump ${active ? 'active' : ''}" role="option" aria-selected="${active}" data-mention-cf="1">
            <span>⌕ Search chats, memory, notes &amp; epics${qLabel}…</span>
            <span class="mention-hint">Context Finder</span>
          </button>
        `;
        return;
      }

      if (row.section === 'sub' && !renderedSubHeader) {
        renderedSubHeader = true;
        listParts.push(`<div class="mention-sec-hdr">Matching inside ${esc(data.dir || rootName)}/ subfolders</div>`);
      }

      if (row.kind === 'up') {
        const destLabel = row.parentDir ? row.parentDir + '/' : (row.rootName || 'root') + '/';
        listParts.push(`
          <div class="mention-row mention-row-up ${active ? 'active' : ''}" role="option" aria-selected="${active}">
            <button type="button" class="mention-item mention-item-dir ${active ? 'active' : ''}" data-mention-up="1" title="Go up to ${esc(destLabel)} (Backspace or ←)">
              <span class="mention-icon" aria-hidden="true">↰</span>
              <span class="mention-main">
                <span class="mention-name">..</span>
                <span class="mention-dir">up to ${esc(destLabel)}</span>
              </span>
            </button>
          </div>
        `);
        return;
      }

      if (row.kind === 'dir') {
        const f = row.item;
        const showDirCtx = showPathDir || row.section === 'sub';
        const nameOffset = f.dir ? f.dir.length + 1 : 0;
        const nameHtml = renderHighlightedSlice(f.name, f.hl, nameOffset);
        const dirHtml = showDirCtx && f.dir
          ? `<span class="mention-dir">${renderHighlightedSlice(f.dir, f.hl, 0)}/</span>`
          : '';
        const countLabel = f.fileCount > 0 ? `${f.fileCount} ${f.fileCount === 1 ? 'file' : 'files'}` : 'empty';
        const modDot = f.hasModified ? '<span class="mention-mod-dot" title="Contains modified files">●</span>' : '';
        const areaBadge = f.inArea && data.mode !== 'browse' ? '<span class="mention-tag">area</span>' : '';
        const addDirBtn = f.attachableCount > 0
          ? `<button type="button" class="mention-add-dir-btn" data-mention-add-dir="${esc(f.path)}" title="Attach ${f.attachableCount} coding file${f.attachableCount === 1 ? '' : 's'} from ${esc(f.path)}/ (Shift+Enter)">+ ${f.attachableCount}</button>`
          : '';
        listParts.push(`
          <div class="mention-row mention-row-dir ${active ? 'active' : ''}" role="option" aria-selected="${active}" data-mention-dir="${esc(f.path)}">
            <button type="button" class="mention-item mention-item-dir ${active ? 'active' : ''}" data-mention-dir="${esc(f.path)}" title="Enter or Tab: open ${esc(f.path)}/ · Shift+Enter: attach coding files">
              <span class="mention-icon" aria-hidden="true">▸</span>
              <span class="mention-main">
                <span class="mention-name">${nameHtml}/</span>
                ${dirHtml}
              </span>
              <span class="mention-meta">
                ${modDot}
                ${areaBadge}
                <span class="mention-count">${esc(countLabel)}</span>
              </span>
            </button>
            ${addDirBtn}
          </div>
        `);
        return;
      }

      if (row.kind === 'file') {
        const f = row.item;
        const attachedPart = this._isPathAttached(f.path);
        const pending = this._mentionPending.has(f.path);
        const checked = Boolean(attachedPart) || pending;
        const isLinked = Boolean(attachedPart && attachedPart.mode === 'link');
        const showDirCtx = showPathDir || row.section === 'sub';
        const nameOffset = f.dir ? f.dir.length + 1 : 0;
        const nameHtml = renderHighlightedSlice(f.name, f.hl, nameOffset);
        const dirHtml = showDirCtx && f.dir
          ? `<span class="mention-dir">${renderHighlightedSlice(f.dir, f.hl, 0)}</span>`
          : '';
        const tok = f.estTokens || (typeof f.size === 'number' && f.size > 0 ? Math.ceil(f.size / 4) : 0);
        const tokLabel = f.binary ? '' : fmtCompactTokens(tok);
        const largeCls = tok >= 30000 ? ' is-large' : '';
        const gitTag = f.gitStatus ? `<span class="mention-git" title="Git status: ${esc(f.gitStatus)}">${esc(f.gitStatus)}</span>` : '';
        const areaBadge = f.inArea && data.mode !== 'browse' ? '<span class="mention-tag">area</span>' : '';
        const modeTag = isLinked ? '<span class="mention-tag">linked</span>' : '';
        const binTag = f.binary ? '<span class="mention-tag">binary</span>' : '';
        const tokBadge = tokLabel ? `<span class="mention-tok${largeCls}" title="~${tok.toLocaleString()} tokens">${esc(tokLabel)}</span>` : '';
        listParts.push(`
          <div class="mention-row mention-row-file ${active ? 'active' : ''} ${checked ? 'is-attached' : ''} ${f.noisy || f.binary ? 'is-muted' : ''}" role="option" aria-selected="${active}" data-mention-path="${esc(f.path)}">
            <button type="button" class="mention-check-btn ${checked ? 'is-checked' : ''} ${pending ? 'is-pending' : ''}" data-mention-toggle="${esc(f.path)}" title="Tab or click: toggle attach &amp; keep picking" aria-label="${checked ? 'Remove' : 'Attach'} ${esc(f.path)}" aria-pressed="${checked}">
              ${pending ? '…' : checked ? '✓' : ''}
            </button>
            <button type="button" class="mention-item mention-item-file ${active ? 'active' : ''}" data-mention-path="${esc(f.path)}" title="${esc(f.path)} — Enter: attach full file · Tab: add &amp; keep picking · Shift+Enter: link path only">
              <span class="mention-main">
                <span class="mention-name">${nameHtml}</span>
                ${dirHtml}
              </span>
              <span class="mention-meta">
                ${gitTag}
                ${modeTag}
                ${binTag}
                ${areaBadge}
                ${tokBadge}
              </span>
            </button>
            <button type="button" class="mention-link-btn" data-mention-link="${esc(f.path)}" title="Attach path link only (minimal tokens)">link</button>
          </div>
        `);
      }
    });

    if (!listParts.length) {
      const emptyMsg = this._mentionLoading
        ? 'Searching workspace…'
        : data.patternInvalid
          ? 'Invalid regular expression'
          : data.mode === 'modified'
            ? 'No modified files match'
            : this.mentionQuery
              ? `No files or folders match “${esc(this.mentionQuery)}”`
              : 'Empty folder';
      listParts.push(`<div class="mention-empty">${emptyMsg}</div>`);
    } else if (data.truncated && data.totalCount > (data.items || []).length) {
      listParts.push(`<div class="mention-more-note">Showing ${(data.items || []).length} of ${data.totalCount} — type to filter</div>`);
    }

    const footHtml = `<div class="mention-foot"><span>Enter open/attach</span><span>Tab multi-add</span><span>Shift+Enter link/folder</span><span>←/Bksp up</span><span>Esc done</span></div>`;

    this.el.mention.innerHTML = `${hdrHtml}<div class="mention-list" data-mention-list>${listParts.join('')}</div>${cfHtml}${footHtml}`;
    const activeEl = this.el.mention.querySelector('.mention-row.active, .mention-cf-jump.active');
    if (activeEl && activeEl.scrollIntoView) activeEl.scrollIntoView({ block: 'nearest' });
  }

  _jumpMentionToContextFinder() {
    const q = this.mentionQuery || '';
    this._finishMention({ stripTrigger: true });
    if (this.onOpenContext) this.onOpenContext({ q });
  }

  async _toggleAttachFile(item, { mode = 'full', closeAfter = false, fromKeyboard = false } = {}) {
    const relPath = item && item.path;
    const cwd = this._currentCwd();
    if (!relPath) return;

    const existing = this._isPathAttached(relPath);
    const isPending = this._mentionPending.has(relPath);

    if (closeAfter) {
      this._finishMention({ stripTrigger: true });
      if (!cwd) return;
      // Already attached in the requested mode: closing finishes cleanly without duplicating or removing.
      if (existing && (existing.mode || 'full') === mode) {
        this.el.input.focus();
        return;
      }
      await this._attachSingleFilePart(cwd, item, mode);
      this.el.input.focus();
      return;
    }

    // Multi-select mode (Tab or checkbox click): toggle off if already attached/pending, else attach & keep open!
    if (existing && (existing.mode || 'full') === mode) {
      this.removePart(existing.id);
      this._mentionJustToggled = false;
      this.sync();
      if (this.mentionOpen) this._renderMention();
      return;
    }
    if (isPending) {
      this._mentionCancelled.add(relPath);
      this._mentionPending.delete(relPath);
      this._mentionJustToggled = false;
      if (this.mentionOpen) this._renderMention();
      return;
    }

    this._mentionPickedCount++;
    this._mentionJustToggled = Boolean(fromKeyboard);

    if (mode === 'link') {
      this.addPart({
        id: `file_${relPath}`,
        kind: 'file',
        mode: 'link',
        label: `${relPath} · link`,
        path: relPath,
        size: item && typeof item.size === 'number' ? item.size : undefined,
        text: '',
      });
      this.sync();
    } else if (cwd) {
      this._mentionCancelled.delete(relPath);
      this._mentionPending.add(relPath);
      if (this.mentionOpen) this._renderMention();
      this._attachSingleFilePart(cwd, item, 'full').finally(() => {
        this._mentionPending.delete(relPath);
        if (this.mentionOpen) this._renderMention();
      });
    }

    // Keyboard Tab workflow:
    // - If user had a filter tail (`@comp` or `@v2/ui/comp`), reset filter back to
    //   the active folder (`@v2/ui/` or `@`) so they can immediately type the next file!
    // - If user was browsing without a filter (`@`, `@v2/ui/`, or `Modified`), advance
    //   selection to the next item so Tab, Tab, Tab walks straight down sibling files!
    if (fromKeyboard && this.mentionOpen) {
      const q = this.mentionQuery || '';
      const hasFilter = Boolean(q && !q.endsWith('/'));
      if (hasFilter) {
        const curDir = this.mentionData && this.mentionData.mode === 'scoped' ? (this.mentionData.dir || '') : '';
        if (curDir) {
          this._setMentionTokenInTextarea(formatMentionPathToken(curDir, true), { dir: undefined });
        } else {
          this._setMentionTokenInTextarea('@', { dir: this.mentionDir });
        }
        return;
      }
      const rows = this.mentionRows || [];
      if (this.mentionSel + 1 < rows.length && rows[this.mentionSel + 1].kind !== 'cf') {
        this.mentionSel++;
      }
    }
    if (this.mentionOpen) this._renderMention();
  }

  async _attachSingleFilePart(cwd, item, mode = 'full') {
    const relPath = item.path;
    if (mode === 'link') {
      this.addPart({
        id: `file_${relPath}`,
        kind: 'file',
        mode: 'link',
        label: `${relPath} · link`,
        path: relPath,
        size: item && typeof item.size === 'number' ? item.size : undefined,
        text: '',
      });
      this.sync();
      return;
    }
    try {
      const res = await api(`/api/v2/files/read?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(relPath)}&scope=repo`);
      if (this._mentionCancelled.has(relPath)) {
        this._mentionCancelled.delete(relPath);
        return;
      }
      const f = (res && res.file) || {};
      const content = f.content || '';
      this.addPart({
        id: `file_${relPath}`,
        kind: 'file',
        mode: 'full',
        label: relPath,
        path: relPath,
        absPath: f.absPath || undefined,
        size: typeof f.size === 'number' ? f.size : content.length,
        lines: typeof f.fullLineCount === 'number' ? f.fullLineCount : countTextLines(content),
        estTokens: typeof f.estTokens === 'number' ? f.estTokens : Math.ceil(content.length / 4),
        text: content,
      });
      this.sync();
    } catch (e) {
      this.onToast(`Could not attach ${relPath}: ${e.message}`);
    }
  }

  async _attachBatchFiles(spec, { closeAfter = false, label = 'folder' } = {}) {
    const cwd = this._currentCwd();
    if (!cwd || this._mentionBatchBusy) return;
    if (closeAfter) {
      this._finishMention({ stripTrigger: true });
    }
    this._mentionBatchBusy = true;
    if (this.mentionOpen) this._renderMention();
    try {
      const res = await api('/api/v2/files/read-batch', {
        method: 'POST',
        body: { cwd, scope: 'repo', ...spec },
      });
      const files = (res && Array.isArray(res.files)) ? res.files : [];
      const skipped = (res && Array.isArray(res.skipped)) ? res.skipped : [];
      let added = 0;
      let totalTok = 0;
      for (const f of files) {
        if (!f || !f.path) continue;
        const prev = this._isPathAttached(f.path);
        const tok = typeof f.estTokens === 'number' ? f.estTokens : Math.ceil((f.content || '').length / 4);
        if (!prev || prev.mode === 'link') {
          added++;
          totalTok += tok;
        }
        this.addPart({
          id: `file_${f.path}`,
          kind: 'file',
          mode: 'full',
          label: f.path,
          path: f.path,
          absPath: f.absPath || undefined,
          size: typeof f.size === 'number' ? f.size : (f.content || '').length,
          lines: typeof f.fullLineCount === 'number' ? f.fullLineCount : countTextLines(f.content || ''),
          estTokens: tok,
          text: f.content || '',
        });
      }
      if (added > 0) this._mentionPickedCount += added;
      this.sync();
      if (files.length === 0) {
        const why = skipped.length ? ` (skipped ${skipped.length}: ${skipped[0].reason})` : '';
        this.onToast(`No attachable text files found in ${label}${why}.`);
      } else {
        const tokNote = totalTok > 0 ? ` (${fmtCompactTokens(totalTok)} tok)` : '';
        const skipNote = skipped.length ? ` · skipped ${skipped.length}` : '';
        this.onToast(added > 0
          ? `Attached ${added} file${added === 1 ? '' : 's'} from ${label}${tokNote}${skipNote}.`
          : `All ${files.length} files from ${label} are already attached.`);
      }
    } catch (e) {
      this.onToast(`Could not attach ${label}: ${e.message}`);
    } finally {
      this._mentionBatchBusy = false;
      if (this.mentionOpen) this._renderMention();
      this.el.input.focus();
    }
  }

  _finishMention({ stripTrigger = true } = {}) {
    if (stripTrigger && this.mentionRange && this.el && this.el.input) {
      const ta = this.el.input;
      this._suppressMentionInput = true;
      try {
        this._replaceRange(ta, [this.mentionRange.start, this.mentionRange.end], '');
        this._autoGrow();
      } finally {
        this._suppressMentionInput = false;
      }
    }
    this._closeMention();
  }

  _pickMention(item, { mode = 'full' } = {}) {
    return this._toggleAttachFile(item, { mode, closeAfter: true });
  }

  _closeMention() {
    this._mentionSeq++;
    if (this._mentionTimer) { clearTimeout(this._mentionTimer); this._mentionTimer = null; }
    if (this._mentionAbort) { try { this._mentionAbort.abort(); } catch {} this._mentionAbort = null; }
    this.mentionOpen = false;
    this.mentionItems = [];
    this.mentionRows = [];
    this.mentionData = null;
    this.mentionSel = 0;
    this.mentionQuery = '';
    this.mentionRange = null;
    this.mentionDir = undefined;
    this.mentionFilter = '';
    this._mentionPickedCount = 0;
    this._mentionJustToggled = false;
    this._mentionLoading = false;
    if (this.el && this.el.mention) this.el.mention.hidden = true;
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
    const remoteNode = typeof this.store.getSelectedRemoteNode === 'function'
      ? this.store.getSelectedRemoteNode()
      : null;
    const nodeMaxAccess = remoteNode && (remoteNode.maxAccessMeta || remoteNode.maxAccess);
    if (remoteNode && nodeMaxAccess && nodeMaxAccess !== 'full') {
      const capRank = nodeMaxAccess === 'look' ? 0 : nodeMaxAccess === 'ask' ? 1 : 2;
      const ranks = { look: 0, ask: 1, full: 2 };
      const label = remoteNode.name || remoteNode.id;
      for (const mode of ['look', 'ask', 'full']) {
        if (ranks[mode] > capRank) {
          result[mode].ok = false;
          result[mode].reason = `${label} caps remote access to ${nodeMaxAccess}`;
        }
      }
    }
    return result;
  }

  _renderTargetPop() {
    if (!this.el.targetSeg) return;
    const cur = this.store.selectedExecutionTarget || { kind: 'local' };
    const nodes = Array.isArray(this.store.remoteNodes) ? this.store.remoteNodes : [];
    const rows = [];
    const localActive = cur.kind === 'local';
    rows.push(`
      <button type="button" class="v2-mini-row${localActive ? ' active' : ''}" data-exec-kind="local">
        <span class="v2-mini-check" aria-hidden="true">${localActive ? '✓' : ''}</span>
        <span class="v2-mini-col">
          <span class="v2-mini-lbl">Hub (local)</span>
          <span class="v2-mini-desc">Default local Hands on this server</span>
        </span>
      </button>
    `);
    for (const n of nodes) {
      const active = cur.kind === 'remote-node' && cur.nodeId === n.id;
      const dot = n.status === 'online' ? '●' : n.status === 'paused' ? '❚❚' : '○';
      const scope = n.scope === 'personal' ? 'My laptop' : 'Team';
      const hw = n.hardware && Array.isArray(n.hardware.gpus) && n.hardware.gpus.length
        ? `${n.hardware.gpus[0].name}${n.hardware.gpus.length > 1 ? ` ×${n.hardware.gpus.length}` : ''}`
        : (n.hardware && n.hardware.platform ? `${n.hardware.platform}/${n.hardware.arch || ''}` : (n.mode || 'node'));
      const descBits = [scope, n.status || 'offline', hw];
      const nMax = n.maxAccessMeta || n.maxAccess;
      if (nMax && nMax !== 'full') descBits.push(`max ${nMax}`);
      rows.push(`
        <button type="button" class="v2-mini-row${active ? ' active' : ''}" data-exec-kind="remote-node" data-exec-node="${esc(n.id)}">
          <span class="v2-mini-check" aria-hidden="true">${active ? '✓' : ''}</span>
          <span class="v2-mini-col">
            <span class="v2-mini-lbl"><span class="v2-target-dot is-${esc(n.status || 'offline')}">${dot}</span> ${esc(n.name || n.id)}</span>
            <span class="v2-mini-desc">${esc(descBits.join(' · '))}</span>
          </span>
        </button>
      `);
    }
    this.el.targetSeg.innerHTML = rows.join('');

    const selNode = cur.kind === 'remote-node'
      ? nodes.find(n => n && n.id === cur.nodeId) || null
      : null;
    const selDirs = selNode && (Array.isArray(selNode.allowedDirsMeta) ? selNode.allowedDirsMeta : selNode.allowedDirs);
    if (this.el.targetCwdWrap && this.el.targetCwd) {
      this.el.targetCwdWrap.hidden = cur.kind !== 'remote-node';
      if (cur.kind === 'remote-node') {
        if (document.activeElement !== this.el.targetCwd) {
          this.el.targetCwd.value = cur.cwd || '';
        }
        const firstDir = Array.isArray(selDirs) && selDirs.length
          ? selDirs[0]
          : '/path/on/node';
        this.el.targetCwd.placeholder = firstDir;
      }
    }
    if (this.el.targetFoot) {
      if (Array.isArray(selDirs) && selDirs.length) {
        this.el.targetFoot.textContent = `Allowed folders: ${selDirs.join(', ')}`;
      } else if (selNode && selNode.status !== 'online') {
        this.el.targetFoot.textContent = selNode.status === 'paused'
          ? 'Node is paused — resume it in Settings or on the laptop before sending.'
          : 'Node is offline — turns will fail until it reconnects.';
      } else {
        this.el.targetFoot.textContent = 'Manage paired servers & laptops in Settings → Compute Nodes.';
      }
    }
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
      const cls = p.kind === 'project-memory'
        ? 'ctx-chip memory'
        : p.kind === 'pasted'
          ? 'ctx-chip pasted'
          : p.kind === 'context-ref'
            ? 'ctx-chip context-ref'
            : 'ctx-chip';
      const icon = p.icon
        || (p.kind === 'project-memory' ? '◈' : p.kind === 'file' ? '▤' : p.kind === 'include-all' ? '⑂' : p.kind === 'pasted' ? '⎘' : p.kind === 'context-ref' ? '◆' : '✎');
      let title = 'Click to inspect';
      if (p.kind === 'context-ref') {
        title = p.title || 'Attached from Context Finder — click to open in Context Finder';
      } else if (p.kind === 'file' && p.mode === 'link') {
        title = `${p.path || p.label} — linked path only (agent reads on demand)`;
      } else if (p.kind === 'file') {
        const tok = Number(p.estTokens) || (p.text ? Math.ceil(p.text.length / 4) : 0);
        const lines = Number(p.lines) || (p.text ? countTextLines(p.text) : 0);
        const bits = [p.path || p.label];
        if (lines > 0) bits.push(`${lines.toLocaleString()} lines`);
        if (tok > 0) bits.push(`${fmtCompactTokens(tok)} tokens`);
        title = `${bits.join(' · ')} — click to inspect`;
      } else if (p.kind === 'pasted' && p.preview) {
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
      const fileTok = p.kind === 'file' && p.mode !== 'link'
        ? (Number(p.estTokens) || (p.text ? Math.ceil(p.text.length / 4) : 0))
        : 0;
      const depthTag = p.kind === 'context-ref' && p.depthLabel
        ? `<span class="ctx-chip-depth">${esc(p.depthLabel)}</span>`
        : fileTok > 0
          ? `<span class="ctx-chip-depth">${esc(fmtCompactTokens(fileTok))}</span>`
          : '';
      html.push(`
        <span class="${cls}">
          <span class="ctx-chip-label" data-inspect-part="${esc(p.id)}" title="${esc(title)}">${icon} ${esc(p.label)}${depthTag}</span>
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

  _planPoolFor(conn, model = null) {
    const pl = this.store.planLimits;
    if (!pl || !Array.isArray(pl.pools) || !pl.pools.length) return null;
    const routes = pl.routes && typeof pl.routes === 'object' ? pl.routes : {};
    const aid = conn.agentId || '';
    const acct = conn.account || 'default';
    const prov = model && model.id && model.id.includes('/') ? model.id.split('/')[0] : '';
    const candidates = [];
    if (aid === 'claude') candidates.push(acct !== 'default' ? `claude:${acct}` : 'claude:default', 'claude');
    else if (aid === 'codex') candidates.push(acct !== 'default' ? `codex:${acct}` : 'codex', 'pi:openai-codex');
    else if (aid === 'pi' && prov) candidates.push(`pi:${prov}`, prov);
    else if (aid) candidates.push(acct !== 'default' ? `${aid}:${acct}` : aid);
    for (const k of candidates) {
      const r = routes[k];
      const poolKey = typeof r === 'string' ? r : (r && (r.pool || r.poolKey));
      if (poolKey) {
        const hit = pl.pools.find(p => p && p.key === poolKey);
        if (hit) return hit;
      }
    }
    if (aid === 'claude') {
      return pl.pools.find(p => p && p.kind === 'claude' && (acct === 'default' || String(p.key || '').includes(acct))) || null;
    }
    if (aid === 'codex' || (aid === 'pi' && prov === 'openai-codex')) {
      return pl.pools.find(p => p && (p.kind === 'chatgpt' || String(p.key || '').startsWith('codex'))) || null;
    }
    return null;
  }

  _formatPlanBadge(pool) {
    if (!pool) return null;
    const wins = Array.isArray(pool.windows) ? pool.windows : [];
    let worst = null;
    for (const w of wins) {
      if (!w || !Number.isFinite(Number(w.pct))) continue;
      if (!worst || Number(w.pct) > Number(worst.pct)) worst = w;
    }
    const status = pool.status || (worst && worst.pct >= 100 ? 'limited' : worst && worst.pct >= 80 ? 'near' : 'ok');
    const pct = worst ? Math.round(Number(worst.pct)) : null;
    const label = status === 'limited'
      ? `limit${worst && worst.label ? ' · ' + worst.label : ''}`
      : pct != null
        ? `${pct}%${worst && worst.label ? ' · ' + worst.label : ''}`
        : (pool.planLabel || '');
    return label ? { label, status, pct } : null;
  }

  _renderPicker() {
    const q = this.pickerFilter.trim().toLowerCase();
    const avail = this.store.agents.filter(a => a.available && a.models && a.models.length);
    const unavail = this.store.agents.filter(a => !a.available || !a.models || !a.models.length);
    const selected = this.store.selectedTargets || [];
    const parts = [];

    // Estimate current conversation context tokens to preview context-window fit.
    let curCtxTok = 0;
    if (this.store.activeConvId) {
      const last = [...this.store.getActivePath()].reverse().find(n => n && n.kind === 'assistant' && n.usage);
      if (last && last.usage) {
        curCtxTok = Number(last.usage.contextTokens || last.usage.input || 0);
      }
    }

    for (const conn of avail) {
      const matching = conn.models.filter(m =>
        !q || m.label.toLowerCase().includes(q) || m.id.toLowerCase().includes(q) || conn.accountLabel.toLowerCase().includes(q) || (m.group && m.group.toLowerCase().includes(q))
      );
      if (!matching.length) continue;
      const connPool = this._planPoolFor(conn, null);
      const connPlanBadge = this._formatPlanBadge(connPool);
      const quotaLabel = (conn.quota && conn.quota.label) || (connPlanBadge && connPlanBadge.label) || '';
      const quotaCls = connPlanBadge && connPlanBadge.status === 'limited' ? ' is-limited' : connPlanBadge && connPlanBadge.status === 'near' ? ' is-near' : '';
      const quotaHtml = quotaLabel ? `<span class="picker-quota${quotaCls}">${esc(quotaLabel)}</span>` : '';
      const problemHtml = conn.agentProblem ? `<div class="picker-problem">${esc(conn.agentProblem)}</div>` : '';
      const askBadge = conn.capabilities && conn.capabilities.ask && conn.capabilities.ask.state === 'supported' ? 'ask' : '';
      const isSelectedModel = m => selected.some(t => t.agentId === conn.agentId && (t.accountId || 'default') === (conn.account || 'default') && t.modelId === m.id);
      const expanded = Boolean(q || (this._expandedGroups && this._expandedGroups.has(conn.connectionId)));
      const cap = expanded ? matching.length : 48;
      const visible = matching.slice(0, cap);
      const hiddenCount = Math.max(0, matching.length - visible.length);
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
        ${problemHtml}
        ${visible.map(m => {
          const isChecked = isSelectedModel(m);
          const mPool = conn.agentId === 'pi' ? this._planPoolFor(conn, m) : null;
          const mBadge = mPool ? this._formatPlanBadge(mPool) : null;
          const cw = Number(m.contextWindow || 0);
          const fitHtml = cw > 0
            ? (curCtxTok > 0
                ? `<span class="picker-fit${curCtxTok / cw > 0.8 ? ' is-near' : ''}">${Math.min(100, Math.round((curCtxTok / cw) * 100))}% of ${cw >= 1_000_000 ? (cw / 1_000_000).toFixed(0) + 'M' : Math.round(cw / 1000) + 'K'}</span>`
                : `<span class="picker-fit">${cw >= 1_000_000 ? (cw / 1_000_000).toFixed(0) + 'M' : Math.round(cw / 1000) + 'K'}</span>`)
            : '';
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
                ${mBadge ? `<span class="picker-quota${mBadge.status === 'limited' ? ' is-limited' : mBadge.status === 'near' ? ' is-near' : ''}">${esc(mBadge.label)}</span>` : ''}
                ${fitHtml}
                ${askBadge ? `<span class="picker-tag">${esc(askBadge)}</span>` : ''}
                ${m.group && m.group !== conn.name ? `<span>${esc(m.group)}</span>` : ''}
              </div>
            </div>
          `;
        }).join('')}
        ${hiddenCount > 0 ? `<button type="button" class="picker-expand-btn" data-picker-expand="${esc(conn.connectionId)}">Show ${hiddenCount} more models…</button>` : ''}
      </div>`);
    }

    if (unavail.length) {
      parts.push(`<details class="picker-unavail-wrap"><summary class="picker-hint">Other agents (${unavail.length} unavailable)</summary>
        ${unavail.map(c => `<div class="picker-unavail"><strong>${esc(c.accountLabel)}</strong> — ${esc(c.unavailableReason || 'Unavailable')}</div>`).join('')}
      </details>`);
    }

    this.el.pickerList.innerHTML = parts.join('') || '<div class="picker-unavail">No matching models found.</div>';
    if (Number.isInteger(this._pickerFocusIdx) && this._pickerFocusIdx >= 0) {
      const rows = this.el.pickerList.querySelectorAll('.picker-model-row');
      if (rows[this._pickerFocusIdx]) rows[this._pickerFocusIdx].classList.add('is-focused');
    }
  }

  _computeUsageInfo() {
    if (this.compact || !this.store.activeConvId) return { text: '', shortText: '', title: '', warn: false, clickable: false };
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
        ? { text: 'context', shortText: 'ctx', title: 'Click to inspect system prompt, injections, and context window', warn: false, clickable: true }
        : { text: '', shortText: '', title: '', warn: false, clickable: false };
    }
    if (lastUsage.isCumulative && !lastUsage.contextTokens) {
      return {
        text: 'context · inspect',
        shortText: 'ctx',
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
    let shortText = '';
    let warn = false;
    if (used > 0 && win > 0) {
      const pct = Math.min(100, Math.round((used / win) * 100));
      warn = pct >= 80;
      parts.push(`${warn ? '⚠ ' : ''}${fmtTokens(used, true)}/${fmtTokens(win, true)} (${pct}%)`);
      shortText = `${warn ? '⚠ ' : ''}${pct}%`;
    } else if (used > 0) {
      parts.push(`${fmtTokens(used, true)} ctx`);
      shortText = fmtTokens(used, true);
    } else if (lastUsage.output > 0) {
      parts.push(`${fmtTokens(lastUsage.output, true)} out`);
      shortText = `${fmtTokens(lastUsage.output, true)} out`;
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

    return { text: parts.join(' · '), shortText: shortText || parts[0] || '', title: tipLines.join('\n'), warn, clickable: true };
  }

  _syncUsageMeterText() {
    if (!this.el.usageMeter) return;
    const u = this._lastUsageInfo || { text: '', shortText: '', title: '', warn: false, clickable: false };
    const boxW = this.el.box ? this.el.box.clientWidth : 0;
    const useShort = Boolean(u.shortText && boxW > 0 && boxW < 760);
    const label = useShort ? u.shortText : u.text;
    if (this.el.usageMeter.textContent !== label) this.el.usageMeter.textContent = label;
    this.el.usageMeter.classList.toggle('is-compact-ctx', useShort);
  }

  _emitMeta() {
    if (!this.onMetaChange || this.compact) return;
    const raw = (this.el.input && this.el.input.value || '').trim();
    const userParts = (this.parts || []).filter(p => p && p.kind !== 'project-memory');
    const imgCount = (this.images || []).length;
    const hasDraft = Boolean(raw || userParts.length || imgCount);
    let draftLabel = '';
    if (raw) {
      const words = raw.split(/\s+/).filter(Boolean).length;
      draftLabel = `Draft · ${words}w`;
    } else if (userParts.length + imgCount > 0) {
      const n = userParts.length + imgCount;
      draftLabel = `Draft · ${n} attached`;
    }
    const targets = this.store.selectedTargets || [];
    const modelLabel = targets.length
      ? formatTargetLabel(this.store, targets[0]).chipText + (targets.length > 1 ? ` +${targets.length - 1}` : '')
      : '';
    const u = this._lastUsageInfo || {};
    const mic = this.el.micBtn;
    this.onMetaChange({
      hasDraft,
      draftLabel,
      ctxShort: u.shortText || '',
      ctxTitle: u.title || '',
      ctxWarn: !!u.warn,
      modelLabel,
      micVisible: Boolean(mic && !mic.hidden),
      micRecording: Boolean(mic && (mic.getAttribute('aria-pressed') === 'true' || mic.classList.contains('recording') || mic.classList.contains('live'))),
      readOnly: Boolean(this.store.activeConvId && this.store.canAct === false),
      busy: Boolean(this.store.isActiveBusy()),
    });
  }

  sync() {
    const readOnly = !this.compact && !!this.store.activeConvId && this.store.canAct === false;
    const me = typeof window !== 'undefined' ? (window.chatteringMe || (window.peopleState && window.peopleState.me) || null) : null;
    const isGuestViewer = Boolean(me && (me.scope === 'guest' || me.role === 'guest'));
    if (this.el.box) this.el.box.hidden = readOnly;
    let roBar = this.hostEl.querySelector('[data-v2-readonly-bar]');
    let collabBar = this.hostEl.querySelector('[data-v2-collab-bar]');
    if (readOnly) {
      if (collabBar) collabBar.hidden = true;
      if (!roBar) {
        roBar = document.createElement('div');
        roBar.className = 'v2-readonly-bar';
        roBar.dataset.v2ReadonlyBar = '1';
        this.hostEl.appendChild(roBar);
      }
      const owner = (this.store.conversation && this.store.conversation.ownerAccount) || '';
      const who = owner && !isGuestViewer ? ` (${owner}'s account)` : '';
      const canForkRo = Boolean(this.onFork) && !isGuestViewer;
      const msg = isGuestViewer
        ? 'Read only — you can watch this conversation for updates and view project artifacts.'
        : `Read only${who} — you can read this conversation, or fork it into your own branch to continue.`;
      roBar.innerHTML = `<span>${esc(msg)}</span>${canForkRo ? ` <button type="button" class="ghost-btn" data-v2-ro-fork>⤔ Fork into my own branch</button>` : ''}`;
      const fBtn = roBar.querySelector('[data-v2-ro-fork]');
      if (fBtn && canForkRo) fBtn.onclick = () => this.onFork();
      roBar.hidden = false;
      this.el.input.disabled = true;
      return;
    }
    if (roBar) roBar.hidden = true;
    this.el.input.disabled = false;

    // Multiplayer collaboration strip: shown ONLY in shared conversations involving another person
    // so solo chats stay completely quiet and uncluttered.
    if (!this.compact && this.store.activeConvId && this.el.box) {
      const canonicalId = id => {
        if (!id) return '';
        try { if (typeof window !== 'undefined' && typeof window.chatteringPersonId === 'function') return String(window.chatteringPersonId(id) || id); } catch {}
        return String(id);
      };
      const isSelfId = id => {
        if (!id) return false;
        try { if (typeof window !== 'undefined' && typeof window.chatteringIsSelf === 'function') return Boolean(window.chatteringIsSelf(id)); } catch {}
        return Boolean(me && canonicalId(me.id) === canonicalId(id));
      };
      const otherNames = new Map();
      const parts = (this.store.conversation && this.store.conversation.meta && Array.isArray(this.store.conversation.meta.participants))
        ? this.store.conversation.meta.participants
        : [];
      for (const p of parts) {
        if (!p || !p.id || isSelfId(p.id)) continue;
        otherNames.set(canonicalId(p.id), p.name || 'teammate');
      }
      if (this.store.nodes) {
        for (const n of this.store.nodes.values()) {
          if (!n || n.kind !== 'user' || typeof n.author !== 'string' || !n.author.startsWith('user:')) continue;
          const aid = canonicalId(n.author.slice(5));
          if (!aid || isSelfId(aid) || otherNames.has(aid)) continue;
          const u = (n.authorUser && n.authorUser.name)
            || ((typeof window !== 'undefined' && window.peopleState && Array.isArray(window.peopleState.users))
              ? (window.peopleState.users.find(x => x && canonicalId(x.id) === aid) || {}).name
              : '')
            || 'teammate';
          otherNames.set(aid, u);
        }
      }
      const route = 'conversation:v2:' + this.store.activeConvId;
      const livePeople = (typeof window !== 'undefined' && window.peopleState && Array.isArray(window.peopleState.people))
        ? window.peopleState.people.filter(p => p && p.user && p.route === route && !isSelfId(p.user.id))
        : [];
      for (const lp of livePeople) {
        otherNames.set(canonicalId(lp.user.id), lp.user.name || 'teammate');
      }
      const showCollab = otherNames.size > 0;
      if (showCollab) {
        if (!collabBar) {
          collabBar = document.createElement('div');
          collabBar.className = 'v2-collab-bar';
          collabBar.dataset.v2CollabBar = '1';
          this.el.box.before(collabBar);
        }
        const names = [...otherNames.values()];
        const withText = names.length === 1
          ? `with ${names[0]}`
          : names.length === 2
            ? `with ${names[0]} & ${names[1]}`
            : `with ${names[0]} +${names.length - 1} others`;
        const sig = `${this.store.activeConvId}|${withText}|${this.onFork ? 1 : 0}`;
        if (collabBar.dataset.sig !== sig) {
          collabBar.dataset.sig = sig;
          collabBar.innerHTML = `
            <span class="v2-collab-label" title="Your next message appends to this shared conversation for everyone">
              <span class="v2-collab-dot" aria-hidden="true">●</span>
              <strong>Continue here (shared)</strong>
              <span class="v2-collab-who">${esc(withText)}</span>
            </span>
            ${this.onFork ? `<button type="button" class="v2-collab-fork-btn" data-v2-collab-fork title="Create a separate copy of this conversation through the latest turn">⤔ Fork into my own branch</button>` : ''}
          `;
          const fb = collabBar.querySelector('[data-v2-collab-fork]');
          if (fb && this.onFork) fb.onclick = () => this.onFork();
        }
        collabBar.hidden = false;
      } else if (collabBar) {
        collabBar.hidden = true;
      }
    } else if (collabBar) {
      collabBar.hidden = true;
    }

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

    // Subtle execution target chip (only shown when remote compute nodes exist or a non-local target is active)
    if (this.el.targetBtn) {
      const execTarget = this.store.selectedExecutionTarget || { kind: 'local' };
      const remoteNodes = Array.isArray(this.store.remoteNodes) ? this.store.remoteNodes : [];
      const showTarget = !this.compact && (remoteNodes.length > 0 || execTarget.kind !== 'local');
      this.el.targetBtn.hidden = !showTarget;
      if (showTarget) {
        this.el.targetBtn.classList.toggle('is-remote', execTarget.kind === 'remote-node');
        if (execTarget.kind === 'remote-node') {
          const node = remoteNodes.find(n => n && n.id === execTarget.nodeId) || null;
          const st = (node && node.status) || 'offline';
          const dot = st === 'online' ? '●' : st === 'paused' ? '❚❚' : '○';
          const label = (node && node.name) || execTarget.nodeId;
          this.el.targetBtn.classList.toggle('is-paused', st === 'paused');
          this.el.targetBtn.classList.toggle('is-offline', st !== 'online' && st !== 'paused');
          this.el.targetBtn.innerHTML = `<span class="v2-target-dot is-${esc(st)}">${dot}</span> <span class="v2-target-name">${esc(label)}</span> ▾`;
          const nodeMax = node && (node.maxAccessMeta || node.maxAccess);
          const tip = [
            `Remote node: ${label} (${st})`,
            node && node.scope === 'personal' ? 'Personal laptop (only you)' : 'Shared team compute node',
            execTarget.cwd ? `Folder: ${execTarget.cwd}` : '',
            nodeMax && nodeMax !== 'full' ? `Max access: ${nodeMax}` : '',
          ].filter(Boolean).join('\n');
          this.el.targetBtn.title = tip;
        } else if (execTarget.kind === 'project-env') {
          this.el.targetBtn.classList.remove('is-paused', 'is-offline');
          this.el.targetBtn.textContent = '⬡ Env ▾';
          this.el.targetBtn.title = 'Cloud project environment';
        } else {
          this.el.targetBtn.classList.remove('is-paused', 'is-offline');
          this.el.targetBtn.textContent = '◎ Hub ▾';
          this.el.targetBtn.title = 'Running locally on Team Hub — click to route to a GPU server or your laptop';
        }
        if (this.openPop === 'target') this._renderTargetPop();
      }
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

    // Quiet clickable center context-window meter (`291K/512K (57%) · +18K · 97% cached`,
    // automatically compacting to `57%` on Fold/tablet widths so the model name never vanishes)
    const u = this._computeUsageInfo();
    this._lastUsageInfo = u;
    if (this.el.usageMeter) {
      this._syncUsageMeterText();
      this.el.usageMeter.title = u.title || 'Click to inspect context window';
      this.el.usageMeter.hidden = !u.text;
      this.el.usageMeter.classList.toggle('warn', !!u.warn);
      this.el.usageMeter.classList.toggle('is-clickable', Boolean(u.clickable && this.onInspectContext));
    }
    if (this.el.toolsAutoTuck && this.getAutoTuck) {
      const on = Boolean(this.getAutoTuck());
      this.el.toolsAutoTuck.textContent = (on ? '✓ ' : '') + 'Auto-tuck prompt while reading';
    }
    if (this.el.composerHandle) {
      this.el.composerHandle.hidden = !this.store.activeConvId;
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
    this._emitMeta();
  }

  async submit({ forceQueue = false } = {}) {
    if (this.submitting) return;
    const text = this.el.input.value.trim();
    if (!text && !this.parts.length && !this.images.length) return;

    const cgMatch = /^\/graph(?:\s+([\s\S]+))?$/i.exec(text);
    if (cgMatch && !this.compact) {
      const arg = (cgMatch[1] || '').trim();
      const clearInput = () => {
        if (typeof this.onBeforeSubmit === 'function') this.onBeforeSubmit();
        this.el.input.value = '';
        this.el.input.dispatchEvent(new Event('input', { bubbles: true }));
        this._autoGrow();
      };
      if (!arg) {
        clearInput();
        if (this.onOpenComputeGraphModal) this.onOpenComputeGraphModal('');
        return;
      }
      const lower = arg.toLowerCase();
      const latestRun = (Array.isArray(this.store.computeGraphs) && this.store.computeGraphs[0]) || null;
      if (lower === 'open' || lower === 'studio') {
        clearInput();
        if (this.onOpenComputeGraphStudio) this.onOpenComputeGraphStudio(latestRun ? latestRun.id : null);
        return;
      }
      if (lower === 'cancel' || lower === 'stop') {
        if (!latestRun) { this.onToast('No Compute Graph run in this conversation.'); return; }
        this.submitting = true; this.sync();
        try {
          const res = await api(`/api/v2/graphs/runs/${encodeURIComponent(latestRun.id)}/cancel`, { method: 'POST', body: {} });
          if (res && res.run) this.store.upsertComputeGraphRun(res.run, res);
          clearInput();
          this.onToast('Compute Graph stopped.');
        } catch (e) { this.onToast(e.message || 'Could not stop Compute Graph.'); }
        finally { this.submitting = false; this.sync(); }
        return;
      }
      if (lower === 'approve') {
        if (!latestRun || latestRun.status !== 'paused_gate') { this.onToast('No Compute Graph paused at Vision Gate.'); return; }
        this.submitting = true; this.sync();
        try {
          const res = await api(`/api/v2/graphs/runs/${encodeURIComponent(latestRun.id)}/approve`, { method: 'POST', body: {} });
          if (res && res.run) this.store.upsertComputeGraphRun(res.run, res);
          clearInput();
          this.onToast('Vision Gate approved.');
        } catch (e) { this.onToast(e.message || 'Could not approve gate.'); }
        finally { this.submitting = false; this.sync(); }
        return;
      }
      if (lower === 'resume' || lower === 'continue' || lower.startsWith('resume ') || lower.startsWith('continue ')) {
        if (!latestRun || (latestRun.status !== 'interrupted' && latestRun.status !== 'failed')) {
          this.onToast('No interrupted or failed Compute Graph to resume.');
          return;
        }
        const extraArg = arg.split(/\s+/).slice(1).join(' ').trim().toLowerCase();
        const body = { retryFailed: true };
        if (extraArg === 'unlimited' || extraArg === 'none' || extraArg === 'inf') {
          body.maxBudgetUsd = null;
        } else if (extraArg) {
          const num = Number(extraArg.replace(/^\$/, ''));
          if (Number.isFinite(num) && num > 0) body.maxBudgetUsd = num;
        }
        this.submitting = true; this.sync();
        try {
          const res = await api(`/api/v2/graphs/runs/${encodeURIComponent(latestRun.id)}/resume`, { method: 'POST', body });
          if (res && res.run) this.store.upsertComputeGraphRun(res.run, res);
          clearInput();
          if (this.onOpenComputeGraphStudio) this.onOpenComputeGraphStudio(latestRun.id);
          this.onToast('Compute Graph resumed from checkpoint.');
        } catch (e) { this.onToast(e.message || 'Could not resume Compute Graph.'); }
        finally { this.submitting = false; this.sync(); }
        return;
      }
      if (lower === 'apply') {
        if (!latestRun) { this.onToast('No verified Compute Graph run to apply.'); return; }
        this.submitting = true; this.sync();
        try {
          const res = await api(`/api/v2/graphs/runs/${encodeURIComponent(latestRun.id)}/apply`, { method: 'POST', body: {} });
          if (res && res.run) this.store.upsertComputeGraphRun(res.run);
          clearInput();
          this.onToast('Verified Compute Graph changes applied.');
        } catch (e) { this.onToast(e.message || 'Could not apply changes.'); }
        finally { this.submitting = false; this.sync(); }
        return;
      }

      // Quick-start `/graph <goal>` directly into Compute Graph Studio!
      this.submitting = true; this.sync();
      try {
        let convId = this.store.activeConvId;
        const cwd = this._currentCwd();
        const proj = this.store.projects.find(p => p.path === cwd);
        const projectId = this.store.draftProjectId || (proj ? proj.id : (this.store.selectedProjectId || ''));
        if (!convId) {
          const created = await api('/api/v2/conversations', {
            method: 'POST',
            body: {
              title: `❖ ${arg.slice(0, 56)}`,
              cwd,
              projectId,
              focusArea: this._currentArea() || '',
              modeKey: this.store.selectedModeKey || '',
            },
          });
          convId = created.conversation.id;
          await this.store.openConversation(convId);
        }
        const selectedTargets = Array.isArray(this.store.selectedTargets) ? this.store.selectedTargets : [];
        // When 2+ models are explicitly multi-selected in the composer, use them as the swarm roster;
        // otherwise leave roster empty so the Frontier Router spreads across all default frontier models.
        const roster = selectedTargets.length >= 2
          ? selectedTargets.map(t => ({
              agentId: t.agentId,
              accountId: t.accountId || 'default',
              modelId: t.modelId,
              effort: this.store.selectedEffort || undefined,
            }))
          : [];
        const detail = await api('/api/v2/graphs/runs', {
          method: 'POST',
          body: {
            goal: arg,
            cwd,
            projectId,
            conversationId: convId,
            sizing: 'auto',
            roster,
          },
        });
        if (detail && detail.run) {
          this.store.upsertComputeGraphRun(detail.run, detail);
          if (this.onOpenComputeGraphStudio) this.onOpenComputeGraphStudio(detail.run.id);
        }
        clearInput();
        await this.store.loadConversations().catch(() => {});
        this.onToast(`Compute Graph launched (${(detail && detail.run && detail.run.sizing) || 'standard'}).`);
        this.onSubmitted(detail, convId);
      } catch (e) {
        this.onToast(e.message || 'Could not start Compute Graph.');
      } finally {
        this.submitting = false;
        this.sync();
      }
      return;
    }

    const goalMatch = /^\/goal(?:\s+([\s\S]+))?$/i.exec(text);
    if (goalMatch && !this.compact) {
      const arg = (goalMatch[1] || '').trim();
      const clearInput = () => {
        if (typeof this.onBeforeSubmit === 'function') this.onBeforeSubmit();
        this.el.input.value = '';
        this.el.input.dispatchEvent(new Event('input', { bubbles: true }));
        this._autoGrow();
      };
      if (!arg) {
        clearInput();
        if (this.onOpenGoalModal) this.onOpenGoalModal('');
        return;
      }
      const lower = arg.toLowerCase();
      const curGoal = this.store.goal;
      if (lower === 'pause' || lower === 'stop') {
        if (!curGoal) { this.onToast('No active goal on this conversation.'); return; }
        this.submitting = true; this.sync();
        try {
          const res = await api(`/api/v2/goals/${encodeURIComponent(curGoal.id)}/pause`, { method: 'POST', body: {} });
          if (res && res.goal) { this.store.goal = res.goal; this.store.emit('goal'); }
          clearInput();
          this.onToast('Goal paused.');
        } catch (e) { this.onToast(e.message || 'Could not pause goal.'); }
        finally { this.submitting = false; this.sync(); }
        return;
      }
      if (lower === 'resume' || lower === 'continue') {
        if (!curGoal) { this.onToast('No goal to resume on this conversation.'); return; }
        this.submitting = true; this.sync();
        try {
          const res = await api(`/api/v2/goals/${encodeURIComponent(curGoal.id)}/resume`, { method: 'POST', body: {} });
          if (res && res.goal) { this.store.goal = res.goal; this.store.emit('goal'); }
          clearInput();
          this.onToast('Goal resumed.');
        } catch (e) { this.onToast(e.message || 'Could not resume goal.'); }
        finally { this.submitting = false; this.sync(); }
        return;
      }
      if (lower === 'clear' || lower === 'cancel') {
        if (!curGoal) { this.onToast('No active goal to clear.'); return; }
        this.submitting = true; this.sync();
        try {
          await api(`/api/v2/goals/${encodeURIComponent(curGoal.id)}`, { method: 'DELETE' });
          this.store.goal = null;
          this.store.goalAttempts = [];
          this.store.emit('goal');
          clearInput();
          this.onToast('Goal cleared.');
        } catch (e) { this.onToast(e.message || 'Could not clear goal.'); }
        finally { this.submitting = false; this.sync(); }
        return;
      }
      if (lower === 'edit' || lower.startsWith('edit ')) {
        const nextObj = arg.slice(4).trim();
        if (!curGoal) {
          clearInput();
          if (this.onOpenGoalModal) this.onOpenGoalModal(nextObj);
          return;
        }
        if (!nextObj) {
          clearInput();
          if (this.onOpenGoalModal) this.onOpenGoalModal('', curGoal);
          return;
        }
        this.submitting = true; this.sync();
        try {
          const res = await api(`/api/v2/goals/${encodeURIComponent(curGoal.id)}`, { method: 'PATCH', body: { objective: nextObj } });
          if (res && res.goal) { this.store.goal = res.goal; this.store.emit('goal'); }
          clearInput();
          this.onToast('Goal objective updated.');
        } catch (e) { this.onToast(e.message || 'Could not update goal.'); }
        finally { this.submitting = false; this.sync(); }
        return;
      }

      // Quick-start `/goal <objective>` using currently selected model(s) as Roster!
      const quickTargets = (this.store.selectedTargets || []).map(t => ({ ...t, effort: this.store.selectedEffort }));
      this.submitting = true; this.sync();
      try {
        let convId = this.store.activeConvId;
        const execTarget = this.store.selectedExecutionTarget || { kind: 'local' };
        if (!convId) {
          const cwd = this._currentCwd();
          const proj = this.store.projects.find(p => p.path === cwd);
          const created = await api('/api/v2/conversations', {
            method: 'POST',
            body: {
              title: `◎ ${arg.slice(0, 56)}`,
              cwd,
              projectId: this.store.draftProjectId || (proj ? proj.id : (this.store.selectedProjectId || '')),
              focusArea: this._currentArea() || '',
              modeKey: this.store.selectedModeKey || '',
              ...(execTarget.kind !== 'local' ? { executionTarget: execTarget } : {}),
            },
          });
          convId = created.conversation.id;
          await this.store.openConversation(convId);
        }
        const res = await api(`/api/v2/conversations/${encodeURIComponent(convId)}/goal`, {
          method: 'POST',
          body: {
            objective: arg,
            mode: 'goal',
            strategy: quickTargets.length >= 2 ? 'cross_pollinate' : 'failover',
            roster: quickTargets,
            accessMode: this.store.selectedAccess,
          },
        });
        if (res && res.goal) {
          this.store.goal = res.goal;
          this.store.goalAttempts = Array.isArray(res.attempts) ? res.attempts : [];
          this.store.emit('goal');
        }
        clearInput();
        await this.store.loadConversations().catch(() => {});
        this.onToast(`Started goal (${quickTargets.length || 1} ${(quickTargets.length || 1) === 1 ? 'seat' : 'seats'}).`);
        this.onSubmitted(res, convId);
      } catch (e) {
        this.onToast(e.message || 'Could not start goal.');
      } finally {
        this.submitting = false;
        this.sync();
      }
      return;
    }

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
        if (typeof this.onBeforeSubmit === 'function') this.onBeforeSubmit();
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

    if (typeof this.onBeforeSubmit === 'function') this.onBeforeSubmit();
    this.submitting = true;
    this.sync();

    try {
      let convId = this.store.activeConvId;
      const execTarget = this.store.selectedExecutionTarget || { kind: 'local' };
      const forceNew = this.allowDestinationToggle && this.askDestMode === 'new';
      if (!convId || forceNew) {
        const cwd = this._currentCwd();
        const proj = this.store.projects.find(p => p.path === cwd);
        const created = await api('/api/v2/conversations', {
          method: 'POST',
          body: {
            title: text.slice(0, 64) || 'New conversation',
            cwd,
            projectId: this.store.draftProjectId || (proj ? proj.id : (this.store.selectedProjectId || '')),
            focusArea: this._currentArea() || '',
            modeKey: this.store.selectedModeKey || '',
            ...(execTarget.kind !== 'local' ? { executionTarget: execTarget } : {}),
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
      const contextItems = this.parts
        .filter(p => p && p.kind === 'context-ref' && p.contextItem)
        .map(p => p.contextItem);
      const sendParts = this.parts.filter(p => p && p.kind !== 'context-ref');
      const payload = {
        idempotencyKey,
        text,
        parts: sendParts,
        ...(contextItems.length ? { contextItems } : {}),
        images: this.images.map(i => ({ label: i.label, mimeType: i.mimeType, data: i.data })),
        accessMode: this.store.selectedAccess,
        modeKey: this.store.selectedModeKey || '',
        targets,
        ...(execTarget.kind !== 'local' ? { executionTarget: execTarget } : {}),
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
      this.parts = this.parts.filter(p => p && p.kind === 'context-ref');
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
