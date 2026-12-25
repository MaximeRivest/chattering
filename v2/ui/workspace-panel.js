// Side-by-Side Workspace Panel (`Pair`) + Git Diff + Ctrl+K Floating Ask Box
// (reusing the EXACT same ComposerController!).

import { api } from './state.js';
import { esc, renderDiffHtml } from './markdown.js';
import { ComposerController } from './composer.js';

export class WorkspacePanel {
  constructor(hostEl, store, { onAttachPart, onOpenModal, onCloseModal, onToast, onInspectImage = null, onModalComposerChange = null, getSnippetTrigger = null, onOpenSnippetForm = null }) {
    this.hostEl = hostEl;
    this.store = store;
    this.onAttachPart = onAttachPart;
    this.onOpenModal = onOpenModal;
    this.onCloseModal = onCloseModal;
    this.onToast = onToast;
    this.onInspectImage = onInspectImage;
    this.onModalComposerChange = onModalComposerChange;
    this.getSnippetTrigger = getSnippetTrigger;
    this.onOpenSnippetForm = onOpenSnippetForm;

    this.curDir = '';
    this.openFile = null; // { path, content, dirty }
  }

  _cwd() {
    return (this.store.conversation && this.store.conversation.cwd) || this.store.draftCwd || '';
  }

  async renderFiles() {
    const cwd = this._cwd();
    if (!cwd) {
      this.hostEl.innerHTML = `<p style="color:var(--text-muted);font-size:13px">Pick a project in the sidebar first to browse its files.</p>`;
      return;
    }

    if (this.openFile) {
      this._renderEditor();
      return;
    }

    this.hostEl.innerHTML = `<p style="color:var(--text-muted);font-size:13px">Loading files…</p>`;
    try {
      const res = await api(`/api/v2/files/list?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(this.curDir)}`);
      const entries = res.entries || [];
      const parts = this.curDir ? this.curDir.split('/').filter(Boolean) : [];
      const crumbs = [`<button type="button" class="text-btn" data-dir="">root</button>`];
      let acc = '';
      for (const p of parts) {
        acc = acc ? `${acc}/${p}` : p;
        crumbs.push(`<span>/</span><button type="button" class="text-btn" data-dir="${esc(acc)}">${esc(p)}</button>`);
      }

      this.hostEl.innerHTML = `
        <div class="file-crumbs">${crumbs.join('')}</div>
        <div>
          ${entries.map(e => `
            <button type="button" class="file-row" data-ftype="${esc(e.type)}" data-fpath="${esc(e.path)}">
              <span>${e.type === 'dir' ? '▸ ' : '· '}${esc(e.name)}${e.type === 'dir' ? '/' : ''}</span>
              <span style="font-size:11.5px;color:var(--text-faint)">${e.type === 'file' ? Math.ceil((e.size || 0) / 1024) + ' KB' : ''}</span>
            </button>
          `).join('') || '<div style="color:var(--text-muted);font-size:13px">Empty folder.</div>'}
        </div>
      `;

      this.hostEl.onclick = async ev => {
        const dirBtn = ev.target.closest('[data-dir]');
        if (dirBtn) { this.curDir = dirBtn.dataset.dir; this.renderFiles(); return; }
        const row = ev.target.closest('[data-fpath]');
        if (!row) return;
        if (row.dataset.ftype === 'dir') {
          this.curDir = row.dataset.fpath;
          this.renderFiles();
        } else {
          await this.openFilePath(row.dataset.fpath);
        }
      };
    } catch (e) {
      this.hostEl.innerHTML = `<div class="error-banner">${esc(e.message)}</div>`;
    }
  }

  async openFilePath(relPath) {
    const cwd = this._cwd();
    try {
      const res = await api(`/api/v2/files/read?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(relPath)}`);
      this.openFile = { path: relPath, content: res.file.content || '', dirty: false };
      this._renderEditor();
    } catch (e) {
      this.onToast(e.message);
    }
  }

  _renderEditor() {
    const f = this.openFile;
    this.hostEl.innerHTML = `
      <div class="file-editor-bar">
        <button type="button" class="ghost-btn" data-back-files>← Files</button>
        <strong style="font-family:var(--font-mono);font-size:12.5px;flex:1;overflow:hidden;text-overflow:ellipsis">${esc(f.path)}</strong>
        <button type="button" class="ghost-btn" data-ask-file title="Ask about this file or selected lines (Ctrl+K)">Ctrl+K Ask</button>
        <button type="button" class="ghost-btn" data-clip-file>Clip to chat</button>
        <button type="button" class="btn-primary" data-save-file disabled>Save</button>
      </div>
      <textarea class="file-editor" data-file-textarea spellcheck="false"></textarea>
    `;
    const ta = this.hostEl.querySelector('[data-file-textarea]');
    const saveBtn = this.hostEl.querySelector('[data-save-file]');
    ta.value = f.content;

    ta.addEventListener('input', () => {
      f.content = ta.value;
      f.dirty = true;
      saveBtn.disabled = false;
    });

    ta.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        this._openCtrlKAsk(ta);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        this._saveCurrentFile(saveBtn);
      }
    });

    this.hostEl.onclick = e => {
      if (e.target.closest('[data-back-files]')) {
        this.openFile = null;
        this.renderFiles();
      } else if (e.target.closest('[data-save-file]')) {
        this._saveCurrentFile(saveBtn);
      } else if (e.target.closest('[data-clip-file]')) {
        const sel = this._selectionFrom(ta);
        this.onAttachPart(sel);
        this.onToast(`Clipped ${sel.label} to chat.`);
      } else if (e.target.closest('[data-ask-file]')) {
        this._openCtrlKAsk(ta);
      }
    };
  }

  _selectionFrom(ta) {
    const f = this.openFile;
    const start = ta.selectionStart || 0;
    const end = ta.selectionEnd || 0;
    if (end > start) {
      const startLine = ta.value.slice(0, start).split('\n').length;
      const endLine = ta.value.slice(0, end).split('\n').length;
      return {
        id: `file_${f.path}_${startLine}_${endLine}`,
        kind: 'file',
        label: `${f.path}:${startLine}-${endLine}`,
        path: f.path,
        startLine,
        endLine,
        text: ta.value.slice(start, end),
      };
    }
    return {
      id: `file_${f.path}`,
      kind: 'file',
      label: f.path,
      path: f.path,
      text: ta.value,
    };
  }

  _openCtrlKAsk(ta) {
    const part = this._selectionFrom(ta);
    let compactComposer = null;
    this.onOpenModal(`
      <div class="modal-hdr">
        <h2>Ask about ${esc(part.label)}</h2>
        <button type="button" class="icon-btn" data-close-modal aria-label="Close">✕</button>
      </div>
      <div id="ctrlKComposerHost"></div>
    `, modalEl => {
      const host = modalEl.querySelector('#ctrlKComposerHost');
      compactComposer = new ComposerController(host, this.store, {
        compact: true,
        allowDestinationToggle: true,
        initialParts: [part],
        onToast: this.onToast,
        onInspectImage: this.onInspectImage,
        getSnippetTrigger: this.getSnippetTrigger,
        onOpenSnippetForm: this.onOpenSnippetForm,
        onSubmitted: () => {
          if (typeof this.onModalComposerChange === 'function') this.onModalComposerChange(null);
          if (compactComposer) compactComposer.dispose();
          this.onCloseModal();
        },
      });
      if (typeof this.onModalComposerChange === 'function') this.onModalComposerChange(compactComposer);
      compactComposer.focus();
      return () => {
        if (typeof this.onModalComposerChange === 'function') this.onModalComposerChange(null);
        if (compactComposer) compactComposer.dispose();
      };
    });
  }

  async _saveCurrentFile(saveBtn) {
    if (!this.openFile) return;
    const cwd = this._cwd();
    saveBtn.disabled = true;
    try {
      await api('/api/v2/files/write', {
        method: 'PUT',
        body: { cwd, path: this.openFile.path, content: this.openFile.content },
      });
      this.openFile.dirty = false;
      this.onToast(`Saved ${this.openFile.path}`);
    } catch (e) {
      this.onToast(e.message);
      saveBtn.disabled = false;
    }
  }

  async renderDiff() {
    const cwd = this._cwd();
    if (!cwd) {
      this.hostEl.innerHTML = `<p style="color:var(--text-muted);font-size:13px">Pick a project folder to inspect git changes.</p>`;
      return;
    }
    this.hostEl.innerHTML = `<p style="color:var(--text-muted);font-size:13px">Checking git status…</p>`;
    try {
      const res = await api(`/api/v2/files/diff?cwd=${encodeURIComponent(cwd)}`);
      if (!res.isGit) {
        this.hostEl.innerHTML = `<p style="color:var(--text-muted);font-size:13px">This folder is not a git repository.</p>`;
        return;
      }
      this.hostEl.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center">
          <strong>${esc(res.branch || 'git')}</strong>
          <span style="font-size:12px;color:var(--text-muted)">${res.files.length} changed file${res.files.length === 1 ? '' : 's'}</span>
        </div>
        ${res.files.length ? `<div style="font-family:var(--font-mono);font-size:12px">${res.files.map(f => `<div>${esc(f.status)} ${esc(f.path)}</div>`).join('')}</div>` : ''}
        ${res.diff ? `<div class="diff-view">${renderDiffHtml(res.diff)}</div>` : '<p style="color:var(--text-muted);font-size:13px">Working tree is clean.</p>'}
      `;
    } catch (e) {
      this.hostEl.innerHTML = `<div class="error-banner">${esc(e.message)}</div>`;
    }
  }
}
