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
    this._lastCwd = '';
    this._dirInitialized = false;
    this.openFile = null; // { path, content, dirty }
    this.diffMode = 'working'; // 'working' | 'branch'
    this.diffFile = '';
    this.showNoisyDiff = false;
  }

  _cwd() {
    return (this.store.conversation && this.store.conversation.cwd) || this.store.draftCwd || '';
  }

  _area() {
    return (this.store.conversation && this.store.conversation.meta && this.store.conversation.meta.focusArea)
      || this.store.draftArea
      || '';
  }

  async renderFiles() {
    const cwd = this._cwd();
    if (!cwd) {
      this.hostEl.innerHTML = `<p style="color:var(--text-muted);font-size:13px">Pick a project in the sidebar first to browse its files.</p>`;
      return;
    }

    if (cwd !== this._lastCwd) {
      this._lastCwd = cwd;
      this._dirInitialized = false;
      this.curDir = '';
      this.openFile = null;
      this.diffFile = '';
    }

    if (this.openFile) {
      this._renderEditor();
      return;
    }

    this.hostEl.innerHTML = `<p style="color:var(--text-muted);font-size:13px">Loading files…</p>`;
    try {
      const reqDir = this._dirInitialized ? this.curDir : '';
      let res = await api(`/api/v2/files/list?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(reqDir)}&scope=repo&rich=1`);
      if (this.openFile) { this._renderEditor(); return; }
      if (!this._dirInitialized) {
        this._dirInitialized = true;
        if (res.cwdRel) {
          this.curDir = res.cwdRel;
          res = await api(`/api/v2/files/list?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(this.curDir)}&scope=repo&rich=1`);
          if (this.openFile) { this._renderEditor(); return; }
        }
      }
      const entries = res.entries || [];
      const rootName = res.root ? res.root.split('/').filter(Boolean).pop() : 'root';
      const packages = Array.isArray(res.packages) ? res.packages : [];
      const parts = this.curDir ? this.curDir.split('/').filter(Boolean) : [];
      const crumbs = [`<button type="button" class="text-btn" data-dir="" title="${esc(res.root || cwd)}">${esc(rootName)}</button>`];
      let acc = '';
      for (const p of parts) {
        acc = acc ? `${acc}/${p}` : p;
        crumbs.push(`<span>/</span><button type="button" class="text-btn" data-dir="${esc(acc)}">${esc(p)}</button>`);
      }

      const pkgBar = packages.length > 1 ? `
        <div class="wp-pkg-bar" aria-label="Packages">
          ${packages.slice(0, 12).map(pk => {
            const on = this.curDir === pk.rel || this.curDir.startsWith(pk.rel + '/');
            return `<button type="button" class="wp-pkg-pill ${on ? 'active' : ''}" data-dir="${esc(pk.rel)}" title="${esc(pk.rel)} (${esc(pk.kind)})">${esc(pk.name)}</button>`;
          }).join('')}
        </div>
      ` : '';

      this.hostEl.innerHTML = `
        <div class="file-crumbs">${crumbs.join('')}</div>
        ${pkgBar}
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

  async openFilePath(rawPath) {
    const cwd = this._cwd();
    let relPath = String(rawPath || '').trim().replace(/:\d+(?::\d+)?$/, '');
    if (!relPath) return;
    if (cwd) {
      const cleanCwd = cwd.replace(/\/+$/, '');
      if (relPath.startsWith(cleanCwd + '/')) relPath = relPath.slice(cleanCwd.length + 1);
    }
    const token = { path: relPath, content: '', dirty: false, loading: true };
    this.openFile = token;
    this.hostEl.innerHTML = `<p style="color:var(--text-muted);font-size:13px">Loading ${esc(relPath)}…</p>`;
    try {
      const res = await api(`/api/v2/files/read?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(relPath)}&scope=repo`);
      if (this.openFile !== token) return;
      this.openFile = { path: res.file?.path || relPath, content: res.file.content || '', dirty: false };
      this._renderEditor();
    } catch (e) {
      if (this.openFile === token) this.openFile = null;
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
        body: { cwd, path: this.openFile.path, content: this.openFile.content, scope: 'repo' },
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
    if (cwd !== this._lastCwd) {
      this._lastCwd = cwd;
      this._dirInitialized = false;
      this.curDir = '';
      this.openFile = null;
      this.diffFile = '';
    }
    this.hostEl.innerHTML = `<p style="color:var(--text-muted);font-size:13px">Checking git status…</p>`;
    try {
      const qs = new URLSearchParams({ cwd, mode: this.diffMode });
      const area = this._area();
      if (area) qs.set('area', area);
      if (this.diffFile) qs.set('file', this.diffFile);
      const res = await api(`/api/v2/files/diff?${qs.toString()}`);
      if (!res.isGit) {
        this.hostEl.innerHTML = `<p style="color:var(--text-muted);font-size:13px">This folder is not a git repository.</p>`;
        return;
      }
      const allFiles = Array.isArray(res.files) ? res.files : [];
      const noisyFiles = allFiles.filter(f => f.noisy);
      const visibleFiles = this.showNoisyDiff ? allFiles : allFiles.filter(f => !f.noisy);
      const groups = new Map();
      for (const f of visibleFiles) {
        const key = f.pkg || f.group || '(root)';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(f);
      }
      const baseLabel = res.baseRef ? `vs ${res.baseRef}` : 'Branch diff';

      this.hostEl.innerHTML = `
        <div class="wp-diff-head">
          <div class="wp-diff-title">
            <strong>⎇ ${esc(res.branch || 'git')}</strong>
            <span class="wp-diff-count">${allFiles.length} file${allFiles.length === 1 ? '' : 's'}</span>
          </div>
          <div class="wp-diff-modes" role="group" aria-label="Diff mode">
            <button type="button" class="wp-mode-btn ${this.diffMode === 'working' ? 'active' : ''}" data-diff-mode="working">Working tree</button>
            <button type="button" class="wp-mode-btn ${this.diffMode === 'branch' ? 'active' : ''}" data-diff-mode="branch">${esc(baseLabel)}</button>
          </div>
        </div>
        ${this.diffFile ? `
          <div class="wp-diff-focusbar">
            <button type="button" class="text-btn" data-diff-file="">← All files</button>
            <code class="wp-diff-focuspath">${esc(this.diffFile)}</code>
          </div>
        ` : ''}
        ${visibleFiles.length ? `
          <div class="wp-diff-groups">
            ${[...groups.entries()].map(([pkg, items]) => `
              <details class="wp-diff-group" open>
                <summary class="wp-diff-group-hdr"><span>${esc(pkg)}</span><span>${items.length}</span></summary>
                <div class="wp-diff-list">
                  ${items.map(f => `
                    <button type="button" class="wp-diff-file ${this.diffFile === f.path ? 'active' : ''}" data-diff-file="${esc(f.path)}">
                      <span class="wp-diff-st">${esc(f.status)}</span>
                      <span class="wp-diff-path">${esc(f.path)}</span>
                      ${f.additions != null ? `<span class="wp-diff-stat">+${f.additions}/−${f.deletions || 0}</span>` : ''}
                    </button>
                  `).join('')}
                </div>
              </details>
            `).join('')}
          </div>
        ` : ''}
        ${noisyFiles.length ? `
          <div class="wp-diff-noisy-row">
            <button type="button" class="text-btn" data-toggle-noisy>
              ${this.showNoisyDiff ? 'Hide' : 'Show'} ${noisyFiles.length} generated / lock file${noisyFiles.length === 1 ? '' : 's'}
            </button>
          </div>
        ` : ''}
        ${res.diff ? `<div class="diff-view">${renderDiffHtml(res.diff)}</div>` : `<p style="color:var(--text-muted);font-size:13px">${this.diffMode === 'branch' ? 'No branch changes against base.' : 'Working tree is clean.'}</p>`}
        ${res.truncated ? `<div class="wp-diff-trunc">Diff truncated for display — click a file above to inspect it individually.</div>` : ''}
      `;

      this.hostEl.onclick = ev => {
        const modeBtn = ev.target.closest('[data-diff-mode]');
        if (modeBtn) {
          this.diffMode = modeBtn.dataset.diffMode === 'branch' ? 'branch' : 'working';
          this.diffFile = '';
          this.renderDiff();
          return;
        }
        const fileBtn = ev.target.closest('[data-diff-file]');
        if (fileBtn) {
          const next = fileBtn.dataset.diffFile || '';
          this.diffFile = this.diffFile === next ? '' : next;
          this.renderDiff();
          return;
        }
        if (ev.target.closest('[data-toggle-noisy]')) {
          this.showNoisyDiff = !this.showNoisyDiff;
          this.renderDiff();
        }
      };
    } catch (e) {
      this.hostEl.innerHTML = `<div class="error-banner">${esc(e.message)}</div>`;
    }
  }
}
