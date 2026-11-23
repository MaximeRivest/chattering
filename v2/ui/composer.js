// ONE Reusable ComposerController for Chattering v2.
//
// Mounted identically in:
//   1. Main chat dock
//   2. Floating Ctrl+K File Ask modal (with `New chat` vs `Add to current chat` toggle)
//
// Never tears down the textarea when catalogs or run state update.

import { api } from './state.js';
import { esc } from './markdown.js';

const EFFORT_ORDER = ['quick', 'normal', 'deep', 'max'];
const EFFORT_LABELS = { quick: 'Quick', normal: 'Normal', deep: 'Deep', max: 'Max' };

export class ComposerController {
  constructor(hostEl, store, {
    compact = false,
    onInspectPart = null,
    onToast = null,
    onSubmitted = null,
    onOpenContext = null,
    onOpenLiveTerminal = null,
    wireSpeech = null,
    initialParts = [],
    allowDestinationToggle = false,
  } = {}) {
    this.hostEl = hostEl;
    this.store = store;
    this.compact = compact;
    this.onInspectPart = onInspectPart;
    this.onToast = onToast || (() => {});
    this.onSubmitted = onSubmitted || (() => {});
    this.onOpenContext = onOpenContext;
    this.onOpenLiveTerminal = onOpenLiveTerminal;
    this.wireSpeech = wireSpeech;
    this.allowDestinationToggle = allowDestinationToggle;

    this.parts = [...initialParts]; // { id, kind, label, text, path?, startLine?, endLine? }
    this.images = [];               // { id, label, mimeType, data, preview }
    this.branchParentId = null;     // when editing or branching from an earlier node
    this.branchBannerText = '';
    this.askDestMode = store.activeConvId ? 'current' : 'new'; // for compact Ctrl+K modal
    this.pickerOpen = false;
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
        <textarea class="composer-textarea" data-input rows="${this.compact ? 3 : 2}"
          placeholder="Ask anything…  (@ to clip a file, paste an image, Shift+Tab for thinking depth)"></textarea>
        <div class="capability-note" data-cap-note hidden></div>
        <div class="composer-controls">
          <div class="dial-group">
            <button type="button" class="dial-btn" data-model-btn title="Choose who answers (check 2+ to compare side by side)"></button>
            <select class="dial-select" data-mode-select hidden aria-label="Prompt mode" title="Prompt mode"></select>
            <div class="segmented" data-effort-seg role="group" aria-label="How hard it thinks">
              <button type="button" data-effort="quick">Quick</button>
              <button type="button" data-effort="normal">Normal</button>
              <button type="button" data-effort="deep">Deep</button>
              <button type="button" data-effort="max">Max</button>
            </div>
            <div class="segmented" data-access-seg role="group" aria-label="How much freedom">
              <button type="button" data-access="look">Just look</button>
              <button type="button" data-access="ask">Ask me first</button>
              <button type="button" data-access="full">Full access</button>
            </div>
          </div>
          <div class="send-group">
            <button type="button" class="ghost-btn" data-ctx-btn hidden title="Find and attach past chats, notes, or files">+ Context</button>
            <button type="button" class="icon-btn" data-mic-btn hidden title="Voice dictation" aria-label="Voice dictation">🎤</button>
            <label class="icon-btn" title="Attach image" aria-label="Attach image">
              📎
              <input type="file" accept="image/*" multiple hidden data-file-input />
            </label>
            <button type="button" class="danger-btn" data-stop-btn hidden>Stop</button>
            <button type="button" class="btn-primary" data-send-btn>Send</button>
          </div>
        </div>
        <div class="picker-popover" data-picker hidden>
          <div class="picker-hdr">
            <input type="search" class="picker-search" data-picker-search placeholder="Filter AI agents or models…" />
            <div class="picker-hint">Click one model to use it — or check 2+ boxes to ask them side by side.</div>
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
      capNote: this.hostEl.querySelector('[data-cap-note]'),
      modelBtn: this.hostEl.querySelector('[data-model-btn]'),
      modeSelect: this.hostEl.querySelector('[data-mode-select]'),
      effortSeg: this.hostEl.querySelector('[data-effort-seg]'),
      accessSeg: this.hostEl.querySelector('[data-access-seg]'),
      ctxBtn: this.hostEl.querySelector('[data-ctx-btn]'),
      micBtn: this.hostEl.querySelector('[data-mic-btn]'),
      fileInput: this.hostEl.querySelector('[data-file-input]'),
      stopBtn: this.hostEl.querySelector('[data-stop-btn]'),
      sendBtn: this.hostEl.querySelector('[data-send-btn]'),
      picker: this.hostEl.querySelector('[data-picker]'),
      pickerSearch: this.hostEl.querySelector('[data-picker-search]'),
      pickerList: this.hostEl.querySelector('[data-picker-list]'),
      mention: this.hostEl.querySelector('[data-mention]'),
      askDestSeg: this.hostEl.querySelector('[data-ask-dest-seg]'),
    };
  }

  _bindEvents() {
    this._onDocClick = e => {
      if (this.pickerOpen && !this.el.box.contains(e.target)) {
        this.pickerOpen = false;
        this.el.picker.hidden = true;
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
      this.pickerOpen = !this.pickerOpen;
      this.el.picker.hidden = !this.pickerOpen;
      if (this.pickerOpen) {
        this._renderPicker();
        this.el.pickerSearch.focus();
      }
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
        // Multi-select toggle (side-by-side comparison!)
        const cur = [...(this.store.selectedTargets || [])];
        const idx = cur.findIndex(t => this._sameTarget(t, target));
        if (idx >= 0) {
          if (cur.length > 1) cur.splice(idx, 1);
        } else {
          cur.push(target);
        }
        this.store.selectedTargets = cur;
      } else {
        // Single-click picks just this one model and closes picker
        this.store.selectedTargets = [target];
        this.pickerOpen = false;
        this.el.picker.hidden = true;
      }
      this.store.savePreferences();
      this._reconcileAccessForTargets();
      this.sync();
      if (this.pickerOpen) this._renderPicker();
    });

    this.el.modeSelect.addEventListener('change', async () => {
      const val = this.el.modeSelect.value || '';
      this.store.selectedModeKey = val;
      this.store.savePreferences();
      if (this.store.activeConvId) {
        api(`/api/v2/conversations/${encodeURIComponent(this.store.activeConvId)}/mode`, {
          method: 'POST',
          body: { modeKey: val },
        }).catch(() => {});
      }
    });

    if (this.onOpenContext) {
      this.el.ctxBtn.hidden = false;
      this.el.ctxBtn.addEventListener('click', () => this.onOpenContext());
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
        this.onOpenLiveTerminal();
      }
    });

    this.el.effortSeg.addEventListener('click', e => {
      const btn = e.target.closest('[data-effort]');
      if (!btn || btn.disabled) return;
      this.store.selectedEffort = btn.dataset.effort;
      this.store.savePreferences();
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
      this.sync();
    });

    this.el.input.addEventListener('input', () => {
      this._autoGrow();
      this._checkMention();
    });

    this.el.input.addEventListener('keydown', e => {
      if (e.isComposing) return;
      if (e.key === 'Escape') {
        if (this.pickerOpen) { this.pickerOpen = false; this.el.picker.hidden = true; e.preventDefault(); return; }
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
    // Replace existing project memory chip if replacing memory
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
      const icon = p.kind === 'project-memory' ? '◈' : p.kind === 'file' ? '📄' : p.kind === 'include-all' ? '⑂' : '✎';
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
      const askBadge = conn.capabilities && conn.capabilities.ask && conn.capabilities.ask.state === 'supported' ? 'Ask OK' : '';
      parts.push(`<div class="picker-group">
        <div class="picker-group-hdr">
          <span>${esc(conn.accountLabel)} · ${esc(conn.maker || '')}</span>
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
                ${askBadge ? `<span>${esc(askBadge)}</span>` : ''}
                ${m.group && m.group !== conn.name ? `<span>${esc(m.group)}</span>` : ''}
              </div>
            </div>
          `;
        }).join('')}
      </div>`);
    }

    if (unavail.length) {
      parts.push(`<details><summary class="picker-hint">Other agents (${unavail.length} unavailable)</summary>
        ${unavail.map(c => `<div class="picker-unavail"><strong>${esc(c.accountLabel)}</strong> — ${esc(c.unavailableReason || 'Unavailable')}</div>`).join('')}
      </details>`);
    }

    this.el.pickerList.innerHTML = parts.join('') || '<div class="picker-unavail">No matching models found.</div>';
  }

  sync() {
    this._renderChips();

    // Destination toggle (compact Ctrl+K modal)
    if (this.el.askDestSeg) {
      for (const b of this.el.askDestSeg.querySelectorAll('[data-dest]')) {
        b.classList.toggle('active', b.dataset.dest === this.askDestMode);
      }
    }

    // Branch / Edit banner
    if (this.branchParentId !== null) {
      this.el.branchBanner.hidden = false;
      this.el.branchText.textContent = this.branchBannerText || 'Branching from earlier turn';
    } else {
      this.el.branchBanner.hidden = true;
    }

    // Model dial label
    const targets = this.store.selectedTargets || [];
    if (!targets.length) {
      this.el.modelBtn.textContent = 'Choose AI ▾';
      this.el.modelBtn.classList.remove('multi');
    } else if (targets.length === 1) {
      const t = targets[0];
      const conn = this.store.agents.find(c => c.agentId === t.agentId && (c.account || 'default') === (t.accountId || 'default'));
      const prefix = conn ? conn.accountLabel : t.agentId;
      this.el.modelBtn.textContent = `${prefix} · ${t.modelLabel} ▾`;
      this.el.modelBtn.classList.remove('multi');
    } else {
      this.el.modelBtn.textContent = `Compare ${targets.length} AIs side by side ▾`;
      this.el.modelBtn.classList.add('multi');
    }

    // Prompt mode selector (when v1 modes are available)
    const modes = Array.isArray(this.store.modes) ? this.store.modes : [];
    if (modes.length && !this.compact) {
      this.el.modeSelect.hidden = false;
      const modeSig = modes.map(m => `${m.key}:${m.label}`).join('|');
      if (this.el.modeSelect.dataset.sig !== modeSig) {
        this.el.modeSelect.dataset.sig = modeSig;
        this.el.modeSelect.innerHTML = `<option value="">Mode: Default</option>` +
          modes.map(m => `<option value="${esc(m.key)}">Mode: ${esc(m.label || m.key)}</option>`).join('');
      }
      const curMode = this.store.selectedModeKey || '';
      if (this.el.modeSelect.value !== curMode) this.el.modeSelect.value = curMode;
    } else {
      this.el.modeSelect.hidden = true;
    }

    // Effort dial
    for (const b of this.el.effortSeg.querySelectorAll('[data-effort]')) {
      b.classList.toggle('active', b.dataset.effort === this.store.selectedEffort);
      b.title = `Thinking depth: ${EFFORT_LABELS[b.dataset.effort]} (Shift+Tab)`;
    }

    // Freedom / access dial with honest capability states
    const sup = this._accessSupportForTargets();
    let note = '';
    for (const b of this.el.accessSeg.querySelectorAll('[data-access]')) {
      const mode = b.dataset.access;
      const ok = sup[mode] ? sup[mode].ok : true;
      b.disabled = !ok;
      b.classList.toggle('active', this.store.selectedAccess === mode);
      b.title = ok ? '' : sup[mode].reason;
      if (!ok && mode === 'ask') note = sup[mode].reason;
    }
    this.el.capNote.hidden = !note;
    if (note) {
      const liveBtn = this.onOpenLiveTerminal
        ? ` <button type="button" class="text-btn" data-open-live-term>Open in agent’s own screen →</button>`
        : '';
      this.el.capNote.innerHTML = `${esc(note)}${liveBtn}`;
    } else {
      this.el.capNote.innerHTML = '';
    }

    // Busy state: Send vs Queue next + Stop button
    const busy = !this.compact && this.store.isActiveBusy();
    this.el.stopBtn.hidden = !busy;
    this.el.sendBtn.textContent = this.submitting
      ? 'Sending…'
      : busy && this.branchParentId === null
        ? 'Queue next'
        : this.branchParentId !== null
          ? 'Branch & send'
          : targets.length > 1
            ? `Ask ${targets.length} AIs`
            : 'Send';
    this.el.sendBtn.disabled = this.submitting || !targets.length;
  }

  async submit() {
    if (this.submitting) return;
    const text = this.el.input.value.trim();
    if (!text && !this.parts.length && !this.images.length) return;

    // Built-in `/compact` command works across every AI!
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
