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

import { api } from './state.js';
import { esc } from './markdown.js';

const EFFORT_ORDER = ['quick', 'normal', 'deep', 'max'];
const EFFORT_LABELS = { quick: 'Quick (low)', normal: 'Normal (medium)', deep: 'Deep (high)', max: 'Max' };
const EFFORT_SHORT = { quick: 'low', normal: 'medium', deep: 'high', max: 'max' };

const ACCESS_META = {
  look: { short: 'look', label: 'Just look', desc: 'Read-only — cannot edit files or change disk' },
  ask: { short: 'ask', label: 'Ask me first', desc: 'Approve commands and edits in chat' },
  full: { short: 'full', label: 'Full access', desc: 'Can edit files and run commands directly' },
};

function fmtCompactTokens(n, upper = false) {
  const num = Number(n || 0);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 1_000_000) return (num / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (num >= 1000) return (num / 1000).toFixed(num >= 100000 ? 0 : 1).replace(/\.0$/, '') + (upper ? 'K' : 'k');
  return String(Math.round(num));
}

function inferContextWindow(store, modelId) {
  const targets = store.selectedTargets || [];
  const t = targets[0];
  const want = String(modelId || (t && t.modelId) || '').toLowerCase();
  if (t) {
    const conn = (store.agents || []).find(c => c.agentId === t.agentId && (c.account || 'default') === (t.accountId || 'default'));
    const m = conn && Array.isArray(conn.models)
      ? conn.models.find(x => x.id === t.modelId || x.modelId === t.modelId)
      : null;
    if (m && Number(m.contextWindow) > 0) return Number(m.contextWindow);
  }
  if (/gemini/.test(want)) return 1_000_000;
  if (/gpt-5|codex/.test(want)) return 272_000;
  if (/claude|opus|sonnet|haiku/.test(want)) return 200_000;
  if (/o1|o3|o4/.test(want)) return 200_000;
  return 0;
}

export class ComposerController {
  constructor(hostEl, store, {
    compact = false,
    onInspectPart = null,
    onToast = null,
    onSubmitted = null,
    onOpenContext = null,
    onOpenLiveTerminal = null,
    onOpenTree = null,
    onOpenFiles = null,
    onOpenDiff = null,
    wireSpeech = null,
    initialParts = [],
    allowDestinationToggle = false,
    hasLiveStrip = false,
  } = {}) {
    this.hostEl = hostEl;
    this.store = store;
    this.compact = compact;
    this.hasLiveStrip = !!hasLiveStrip;
    this.onInspectPart = onInspectPart;
    this.onToast = onToast || (() => {});
    this.onSubmitted = onSubmitted || (() => {});
    this.onOpenContext = onOpenContext;
    this.onOpenLiveTerminal = onOpenLiveTerminal;
    this.onOpenTree = onOpenTree;
    this.onOpenFiles = onOpenFiles;
    this.onOpenDiff = onOpenDiff;
    this.wireSpeech = wireSpeech;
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
    this.submitting = false;

    this._renderShell();
    this._bindEvents();
    this.sync();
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
          placeholder="say the word…" title="Write a message (@ to attach a file, paste an image, Shift+Tab for thinking)"></textarea>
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
                <button type="button" data-attach-btn title="Attach an image">Attach image</button>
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

          <div class="v2-ctxmeter" data-usage-meter></div>

          <div class="compose-right">
            <button type="button" class="v2-dial-chip" data-access-btn title="Permission level"></button>
            <button type="button" class="v2-dial-chip" data-effort-btn title="Thinking depth (Shift+Tab)"></button>
            <button type="button" class="v2-dial-chip v2-model-chip" data-model-btn title="Choose who answers (check 2+ to compare side by side)"></button>
            <button type="button" class="danger-btn" data-stop-btn hidden>Stop</button>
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
      attachBtn: this.hostEl.querySelector('[data-attach-btn]'),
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
      askDestSeg: this.hostEl.querySelector('[data-ask-dest-seg]'),
    };
  }

  _setOpenPop(which) {
    this.openPop = which;
    this.el.picker.hidden = which !== 'picker';
    this.el.effortPop.hidden = which !== 'effort';
    this.el.accessPop.hidden = which !== 'access';
    if (which && this.el.toolsDetails) this.el.toolsDetails.open = false;
    if (which === 'picker') {
      this._renderPicker();
      this.el.pickerSearch.focus();
    }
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
      this.store.savePreferences();
      this._reconcileAccessForTargets();
      this.sync();
      if (this.openPop === 'picker') this._renderPicker();
    });

    this.el.modeSelect.addEventListener('change', async () => {
      const val = this.el.modeSelect.value || '';
      this.store.selectedModeKey = val;
      this.store.savePreferences();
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
      this.store.savePreferences();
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
      this.store.savePreferences();
      this._setOpenPop(null);
      this.sync();
    });

    this.el.input.addEventListener('input', () => {
      this._autoGrow();
      this._checkMention();
    });

    this.el.input.addEventListener('keydown', e => {
      if (e.isComposing) return;
      if (e.key === 'Escape') {
        if (this.openPop) { this._setOpenPop(null); e.preventDefault(); return; }
        if (this.el.toolsDetails && this.el.toolsDetails.open) { this.el.toolsDetails.open = false; e.preventDefault(); return; }
        if (this.mentionOpen) { this._closeMention(); e.preventDefault(); return; }
      }
      if (e.key === 'Tab' && e.shiftKey) {
        e.preventDefault();
        const curIdx = EFFORT_ORDER.indexOf(this.store.selectedEffort);
        this.store.selectedEffort = EFFORT_ORDER[(curIdx + 1) % EFFORT_ORDER.length];
        this.store.savePreferences();
        this.sync();
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        if (this.mentionOpen && this.mentionItems.length) {
          e.preventDefault();
          this._pickMention(this.mentionItems[0]);
          return;
        }
        e.preventDefault();
        this.submit();
      }
    });

    // Paste images straight into the composer
    this.el.input.addEventListener('paste', e => {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      for (const item of items) {
        if (item.type && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) this._addImageFile(file);
        }
      }
    });

    this.el.fileInput.addEventListener('change', () => {
      for (const f of this.el.fileInput.files || []) this._addImageFile(f);
      this.el.fileInput.value = '';
    });

    this.el.chips.addEventListener('click', e => {
      const rm = e.target.closest('[data-rm-part]');
      if (rm) {
        this.parts = this.parts.filter(p => p.id !== rm.dataset.rmPart);
        this._renderChips();
        return;
      }
      const rmImg = e.target.closest('[data-rm-img]');
      if (rmImg) {
        this.images = this.images.filter(i => i.id !== rmImg.dataset.rmImg);
        this._renderChips();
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

    this.el.sendBtn.addEventListener('click', () => this.submit());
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

  _addImageFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const comma = dataUrl.indexOf(',');
      if (comma < 0) return;
      const mimeType = file.type || 'image/png';
      const data = dataUrl.slice(comma + 1);
      this.images.push({
        id: 'img_' + Math.random().toString(36).slice(2, 9),
        label: file.name || 'Pasted image',
        mimeType,
        data,
        preview: dataUrl,
      });
      this._renderChips();
    };
    reader.readAsDataURL(file);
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
    this.parts = this.parts.filter(p => p.id !== id);
    this._renderChips();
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
    if (!img || !img.data) return;
    const mimeType = img.mimeType || img.mime || 'image/png';
    this.images.push({
      id: img.id || ('img_' + Math.random().toString(36).slice(2, 9)),
      label: img.label || img.name || 'Attached image',
      mimeType,
      data: img.data,
      preview: img.preview || `data:${mimeType};base64,${img.data}`,
    });
    this._renderChips();
  }

  clearAttachments() {
    this.parts = [];
    this.images = [];
    this._renderChips();
  }

  setBranchMode(parentId, bannerText, prefillText = '') {
    this.branchParentId = parentId;
    this.branchBannerText = bannerText;
    if (prefillText) {
      this.el.input.value = prefillText;
      this._autoGrow();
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
      this.store.savePreferences();
    }
  }

  _renderChips() {
    const html = [];
    for (const p of this.parts) {
      const cls = p.kind === 'project-memory' ? 'ctx-chip memory' : 'ctx-chip';
      const icon = p.kind === 'project-memory' ? '◈' : p.kind === 'file' ? '▤' : p.kind === 'include-all' ? '⑂' : '✎';
      html.push(`
        <span class="${cls}">
          <span class="ctx-chip-label" data-inspect-part="${esc(p.id)}" title="Click to inspect">${icon} ${esc(p.label)}</span>
          <button type="button" class="ctx-chip-rm" data-rm-part="${esc(p.id)}" aria-label="Remove ${esc(p.label)}">×</button>
        </span>
      `);
    }
    for (const img of this.images) {
      html.push(`
        <span class="ctx-chip">
          <img class="ctx-img-thumb" src="${esc(img.preview)}" alt="" />
          <span class="ctx-chip-label">${esc(img.label)}</span>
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
      parts.push(`<div class="picker-group">
        <div class="picker-group-hdr">
          <span>${esc(conn.accountLabel)}${conn.maker ? ' · ' + esc(conn.maker) : ''}</span>
          ${quotaHtml}
        </div>
        ${matching.slice(0, 28).map(m => {
          const isChecked = selected.some(t => t.agentId === conn.agentId && (t.accountId || 'default') === (conn.account || 'default') && t.modelId === m.id);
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
    if (this.compact || !this.store.activeConvId) return { text: '', warn: false };
    const path = this.store.getActivePath();
    let lastUsage = null;
    let lastModelId = '';
    let totalCost = 0;
    for (const n of path) {
      if (n.kind === 'assistant' && n.usage) {
        lastUsage = n.usage;
        if (n.modelId || n.modelLabel) lastModelId = n.modelId || n.modelLabel;
        if (Number(n.usage.cost || 0) > 0) totalCost += Number(n.usage.cost);
      }
    }
    if (!lastUsage) return { text: '', warn: false };
    const inp = Number(lastUsage.input || lastUsage.inputTokens || 0);
    const out = Number(lastUsage.output || lastUsage.outputTokens || 0);
    const used = inp > 0 ? inp : out;
    const win = inferContextWindow(this.store, lastModelId);
    const parts = [];
    let warn = false;
    if (used > 0 && win > 0) {
      const pct = Math.min(100, Math.round((used / win) * 100));
      warn = pct >= 80;
      parts.push(`~${fmtCompactTokens(used, true)}/${fmtCompactTokens(win, true)} used (${pct}%)`);
    } else {
      if (inp > 0) parts.push(`${fmtCompactTokens(inp, true)} in`);
      if (out > 0) parts.push(`${fmtCompactTokens(out, true)} out`);
    }
    if (totalCost > 0) parts.push(`est. $${totalCost.toFixed(2)}`);
    return { text: parts.join(' · '), warn };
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
      const t = targets[0];
      const conn = this.store.agents.find(c => c.agentId === t.agentId && (c.account || 'default') === (t.accountId || 'default'));
      const prefix = conn && conn.account && conn.account !== 'default' ? `${conn.accountLabel} · ` : '';
      const rawName = t.modelLabel || t.modelId || '';
      const shortName = rawName.includes('/') ? rawName.slice(rawName.indexOf('/') + 1) : rawName;
      this.el.modelBtn.innerHTML = `◇ <span class="mname">${esc(prefix + shortName)}</span> ▾`;
      this.el.modelBtn.title = `${conn ? conn.accountLabel : t.agentId} · ${rawName}`;
      this.el.modelBtn.classList.remove('multi');
    } else {
      const firstRaw = targets[0].modelLabel || targets[0].modelId || '';
      const firstShort = firstRaw.includes('/') ? firstRaw.slice(firstRaw.indexOf('/') + 1) : firstRaw;
      this.el.modelBtn.innerHTML = `◇ <span class="mname">${esc(firstShort)}</span> <span class="mmore">+${targets.length - 1}</span> ▾`;
      this.el.modelBtn.title = targets.map(t => t.modelLabel || t.modelId).join(' + ');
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

    // Quiet center context-window meter (`~53.5K/200K used (27%) · est. $0.29`)
    if (this.el.usageMeter) {
      const u = this._computeUsageInfo();
      this.el.usageMeter.textContent = u.text;
      this.el.usageMeter.classList.toggle('warn', !!u.warn);
    }

    // Busy state: Send vs Queue next. When the Bottom Live Strip is mounted
    // directly above the composer, its `abort` button owns stopping the run so
    // the right-hand send row stays uncluttered.
    const busy = !this.compact && this.store.isActiveBusy();
    this.el.stopBtn.hidden = !busy || this.hasLiveStrip;
    this.el.sendBtn.textContent = this.submitting
      ? 'Sending…'
      : busy && this.branchParentId === null
        ? 'Queue'
        : this.branchParentId !== null
          ? 'Branch'
          : targets.length > 1
            ? `send ×${targets.length}`
            : 'send';
    this.el.sendBtn.disabled = this.submitting || !targets.length;
  }

  async submit() {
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

      const idempotencyKey = 'send_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
      const payload = {
        idempotencyKey,
        text,
        parts: this.parts,
        images: this.images.map(i => ({ label: i.label, mimeType: i.mimeType, data: i.data })),
        accessMode: this.store.selectedAccess,
        modeKey: this.store.selectedModeKey || '',
        targets,
        ...(this.branchParentId !== null ? { parentId: this.branchParentId, intent: 'branch' } : {}),
      };

      const res = await api(`/api/v2/conversations/${encodeURIComponent(convId)}/send`, {
        method: 'POST',
        body: payload,
      });

      this.el.input.value = '';
      this._autoGrow();
      this.parts = [];
      this.images = [];
      this.branchParentId = null;
      this.branchBannerText = '';

      if (res.queued) {
        this.onToast('Queued below the active reply — will run next.');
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
