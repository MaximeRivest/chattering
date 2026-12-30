/* reading-ui.js — the reading list (design/111).

   The job: "I found a paper or a post while at the computer; later, on the
   e-ink tablet or the phone, I want to find it, read it comfortably, and
   mark it, and have my marks count for the project it belongs to."

   Two screens, one route each:
     #reading            the list: what waits (To read), what is done, all;
                         by project; a box to save a link or a PDF here.
     #reading=<id>       one item: the paper (the PDF reader, with its own
                         highlighter and pen, marks kept in a copy) or the
                         article (cleaned, in reading type, highlights and
                         notes on the words); where the reader is, kept for
                         every device; its projects; a note about it; asking
                         an agent about it.
   #browser-connect=CODE opens the list with the browser's code to approve.

   The same reader goes beside a conversation (Beside's kind 'reading').
   Nothing here decides whose library it is: the server answers with the
   requester's own (reading.js, server.js readingRoute).

   Loaded before the app's main script: only definitions run at load; app
   functions (setRoute, toast, startDraftIn, …) are looked up when used. */
(function () {
  'use strict';
  const h = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fn = name => (typeof window[name] === 'function' ? window[name] : null);
  const call = (name, ...args) => { const f = fn(name); return f ? f(...args) : undefined; };
  const view = () => document.getElementById('view');
  const toast = m => call('toast', m);
  const errToast = m => (fn('errToast') ? fn('errToast')(m) : console.error(m));
  const eink = () => typeof isEink === 'function' && isEink();
  async function api(url, opts) {
    const r = await fetch(url, opts);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.error || r.statusText || 'request failed'), { status: r.status });
    return data;
  }
  const post = (url, body) => api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const q = o => new URLSearchParams(Object.entries(o).filter(([, v]) => v != null && v !== '')).toString();
  const fileUrl = (id, name, extra = {}) => '/api/reading/file?' + q({ id, name, ...extra });
  const deviceName = () => {
    const form = document.documentElement.dataset.form;
    if (form === 'eink') return 'e-ink tablet';
    if (form === 'phone' || (matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) <= 600)) return 'phone';
    return matchMedia('(pointer: coarse)').matches ? 'tablet' : 'computer';
  };
  const ago = ts => {
    if (!ts) return '';
    const m = Math.round((Date.now() - Date.parse(ts)) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return m + ' min ago';
    const hr = Math.round(m / 60);
    if (hr < 24) return hr + ' h ago';
    const d = Math.round(hr / 24);
    return d === 1 ? 'yesterday' : d < 30 ? d + ' days ago' : new Date(ts).toLocaleDateString();
  };
  const KIND_WORD = { pdf: 'PDF', article: 'Article', link: 'Link' };

  // ---- the library, as last read ---------------------------------------------
  const lib = { data: null, at: 0, loading: null, error: null };
  function load(force = false) {
    if (lib.loading) return lib.loading;
    if (!force && lib.data && Date.now() - lib.at < 3000) return Promise.resolve(lib.data);
    lib.loading = api('/api/reading').then(d => {
      lib.data = d; lib.at = Date.now(); lib.error = null;
      if (Array.isArray(d && d.items)) {
        if (typeof window.recordSpaceProjectCounts === 'function') window.recordSpaceProjectCounts('reading', d.items);
        if (typeof window.updateSpaceBadges === 'function') {
          window.updateSpaceBadges({ readingTodo: d.items.filter(it => it && it.state !== 'done').length });
        }
      }
      return d;
    }).catch(e => { lib.error = e.message; throw e; }).finally(() => { lib.loading = null; });
    return lib.loading;
  }
  const itemOf = id => (lib.data && lib.data.items.find(it => it.id === id)) || null;
  const projectInfo = name => (lib.data && lib.data.projects.find(p => p.name === name)) || null;
  const projectLabel = name => { const p = projectInfo(name); return (p && p.title) || name; };

  // What the list shows: kept per device.
  const FILTERS = 'chattering.reading.filters';
  const filters = (() => { try { return { tab: 'todo', project: '', q: '', ...JSON.parse(localStorage.getItem(FILTERS) || '{}') }; } catch { return { tab: 'todo', project: '', q: '' }; } })();
  const saveFilters = () => { try { localStorage.setItem(FILTERS, JSON.stringify({ tab: filters.tab, project: filters.project })); } catch {} };

  let screen = null; // { kind: 'list' } | { kind: 'item', id, reader }
  const onPage = () => typeof viewKind !== 'undefined' && viewKind === 'reading';

  // ---- routes ----------------------------------------------------------------
  function dispatch(hash) {
    if (hash.startsWith('browser-connect=')) { let c = hash.slice(16); try { c = decodeURIComponent(c); } catch {} return showList({ code: c }); }
    if (hash.startsWith('reading&')) {
      const params = new URLSearchParams(hash.slice('reading&'.length));
      const proj = params.get('project') || '';
      if (proj) { filters.project = proj; saveFilters(); }
      return showList({ hash });
    }
    if (hash.startsWith('reading=')) { let id = hash.slice(8); try { id = decodeURIComponent(id); } catch {} return showItem(id); }
    return showList();
  }
  function describe(hash) {
    if (hash.startsWith('reading=')) {
      let id = hash.slice(8); try { id = decodeURIComponent(id); } catch {}
      const it = itemOf(id);
      return { kind: 'reading', title: 'reading · ' + ((it && it.title) || id) };
    }
    return { kind: 'reading', title: 'reading list' };
  }
  const hashFor = id => (id ? 'reading=' + encodeURIComponent(id) : 'reading');
  function open(id) { location.hash = '#' + hashFor(id); }

  // ---- the list ----------------------------------------------------------------
  let pendingCode = null;
  async function showList({ code = null, hash = null } = {}) {
    disposeScreen();
    call('markSettingsClosed');
    call('setRoute', 'reading', code ? 'browser-connect=' + encodeURIComponent(code) : (hash || 'reading'));
    screen = { kind: 'list' };
    if (code) pendingCode = { code, info: null };
    if (!lib.data) view().innerHTML = '<div class="empty">opening your reading list…</div>';
    else renderList();
    try { await load(true); } catch (e) { if (onPage() && screen && screen.kind === 'list') view().innerHTML = `<div class="empty">${h(e.message)}</div>`; return; }
    if (pendingCode && !pendingCode.info) {
      pendingCode.info = await api('/api/reading/link?code=' + encodeURIComponent(pendingCode.code)).catch(e => ({ error: e.message }));
    }
    if (onPage() && screen && screen.kind === 'list') renderList();
  }

  function counts(items) {
    const c = { todo: 0, done: 0, all: items.length };
    for (const it of items) if (it.state === 'done') c.done++; else c.todo++;
    return c;
  }
  function matches(it) {
    if (filters.tab === 'todo' && it.state === 'done') return false;
    if (filters.tab === 'done' && it.state !== 'done') return false;
    if (filters.project === ':inbox' && it.projects.length) return false;
    if (filters.project && filters.project !== ':inbox' && !it.projects.includes(filters.project)) return false;
    const s = filters.q.trim().toLowerCase();
    return !s || `${it.title} ${(it.authors || []).join(' ')} ${it.site || ''} ${it.venue || ''} ${it.doi || ''} ${it.projects.join(' ')}`.toLowerCase().includes(s);
  }
  // To read: what is begun first (nearest the end first), then newest.
  function ordered(items) {
    if (filters.tab === 'done') return items.slice().sort((a, b) => String(b.doneAt || b.savedAt).localeCompare(String(a.doneAt || a.savedAt)));
    if (filters.tab !== 'todo') return items;
    const rank = it => (it.state === 'reading' ? 0 : 1);
    return items.slice().sort((a, b) => rank(a) - rank(b) || String(b.savedAt).localeCompare(String(a.savedAt)));
  }
  function progressWords(it) {
    const p = it.place;
    const bits = [];
    if (p && p.page && p.pages) bits.push(`page ${p.page} of ${p.pages}`);
    else if (p && p.fraction != null && p.fraction > 0.02) bits.push(Math.round(p.fraction * 100) + '% read');
    if (it.marks) bits.push(it.marks + (it.marks === 1 ? ' mark' : ' marks'));
    if (it.files && it.files.notes && it.files.notes.length) bits.push('✎ ' + it.files.notes.length);
    return bits.join(' · ');
  }
  function metaWords(it) {
    const authors = (it.authors || []);
    const who = authors.length > 2 ? authors[0].split(/\s+/).pop() + ' et al.' : authors.join(', ');
    return [who, it.venue || it.site, it.year].filter(Boolean).join(' · ');
  }
  function projectsHtml(it) {
    if (it.projects.length) return it.projects.map(p => `<span class="rl-chip" title="Filed under ${h(p)}">${h(projectLabel(p))}</span>`).join('');
    const maybe = (it.suggested || []).filter(s => s.score >= 0.5).slice(0, 2);
    return `<span class="rl-inbox">inbox</span>${maybe.length ? `<span class="rl-maybe">for ${maybe.map(s => `<button type="button" class="rl-chip rl-chip-maybe" data-file="${h(s.project)}" title="File it under ${h(s.project)}">${h(projectLabel(s.project))}?</button>`).join(' ')}</span>` : ''}`;
  }
  function rowHtml(it) {
    const working = (lib.data.working || []).includes(it.id) || it.pending;
    return `<li class="rl-row${it.state === 'done' ? ' rl-done' : ''}" data-id="${h(it.id)}">
      <a class="rl-row-main" href="#${h(hashFor(it.id))}">
        <span class="rl-row-title"><span class="rl-kind rl-kind-${it.kind}">${KIND_WORD[it.kind] || ''}</span>${h(it.title)}</span>
        <span class="rl-row-meta">${h(metaWords(it))}${metaWords(it) ? ' · ' : ''}saved ${h(ago(it.savedAt))}${it.retracted ? ' · <span class="rl-bad">retracted</span>' : ''}</span>
        ${progressWords(it) || working || it.problem ? `<span class="rl-row-progress">${h(progressWords(it))}${working ? `${progressWords(it) ? ' · ' : ''}<span class="rl-dim">finding the rest…</span>` : ''}${it.problem ? ` <span class="rl-bad">${h(it.problem)}</span>` : ''}</span>` : ''}
      </a>
      <div class="rl-row-side">
        <span class="rl-row-projects">${projectsHtml(it)}</span>
        <span class="rl-row-buttons">
          <button type="button" class="rl-small" data-act="${it.state === 'done' ? 'undone' : 'done'}" title="${it.state === 'done' ? 'Back to the list to read' : 'Read: move it to Done'}">${it.state === 'done' ? 'to read' : '✓ done'}</button>
          <button type="button" class="rl-small" data-act="more" aria-haspopup="menu" title="More">⋯</button>
        </span>
      </div>
    </li>`;
  }
  function renderList() {
    const data = lib.data;
    if (!data) return;
    const items = data.items;
    const c = counts(items);
    const shown = ordered(items.filter(matches));
    const withItems = [...new Set(items.flatMap(it => it.projects))].sort((a, b) => projectLabel(a).localeCompare(projectLabel(b)));
    const inbox = items.filter(it => !it.projects.length).length;
    if (filters.project && filters.project !== ':inbox' && !withItems.includes(filters.project)) filters.project = '';
    const tab = (id, label, n) => `<button type="button" role="tab" aria-selected="${filters.tab === id}" data-tab="${id}">${label} <span class="rl-count">${n}</span></button>`;
    const empty = !items.length;
    view().innerHTML = `<div class="rl-view rl-list">
      <div class="rl-list-head">
        <h1>Reading</h1>
        ${empty ? '<p class="rl-lede">Papers and articles you save, to read and mark on any device. Your marks stay with them, for you and for the agents of their projects.</p>' : ''}
      </div>
      ${pendingCode ? linkApprovalHtml() : ''}
      <form class="rl-add" id="rdAdd">
        <input type="url" id="rdAddUrl" placeholder="Paste a link to save: a paper, an article, a PDF" autocomplete="off" spellcheck="false" aria-label="Address to save">
        <button type="submit" class="primary">Save</button>
        <label class="rl-small rl-file" title="Save PDF files from this device">PDF… <input type="file" id="rdAddFile" accept="application/pdf,.pdf" multiple hidden></label>
      </form>
      ${empty ? '' : `<div class="rl-bar">
        <div class="rl-tabs" role="tablist">${tab('todo', 'To read', c.todo)}${tab('done', 'Done', c.done)}${tab('all', 'All', c.all)}</div>
        <div class="rl-filter">
          <select id="rdProject" aria-label="Project">
            <option value="">all projects</option>
            ${inbox ? `<option value=":inbox"${filters.project === ':inbox' ? ' selected' : ''}>inbox (no project) · ${inbox}</option>` : ''}
            ${withItems.map(p => `<option value="${h(p)}"${filters.project === p ? ' selected' : ''}>${h(projectLabel(p))} · ${items.filter(it => it.projects.includes(p)).length}</option>`).join('')}
          </select>
          ${items.length > 8 ? `<input type="search" id="rdSearch" placeholder="Find" value="${h(filters.q)}" aria-label="Find in the list">` : ''}
        </div>
      </div>`}
      ${empty ? emptyHtml() : shown.length ? `<ul class="rl-items">${shown.map(rowHtml).join('')}</ul>` : `<p class="rl-dim rl-none">${filters.tab === 'todo' ? 'Nothing waiting here.' : 'Nothing here.'}</p>`}
      ${browserHtml(empty)}
    </div>`;
    wireList();
  }
  function emptyHtml() {
    return `<div class="rl-empty">
      <p><b>Nothing saved yet.</b> Three ways to save something to read:</p>
      <ol>
        <li><b>On the computer:</b> the Chattering button in your browser, or <kbd>Alt+Shift+S</kbd>, saves the page you are on (below: how to add it).</li>
        <li><b>On a phone or the tablet:</b> <i>Share</i> → <i>Chattering</i> from any app (the Chattering app).</li>
        <li><b>Here:</b> paste a link above, or drop a PDF on this page.</li>
      </ol>
    </div>`;
  }
  function browserHtml(open) {
    const browsers = (lib.data && lib.data.browsers) || [];
    const origin = location.origin;
    return `<details class="rl-browser"${open || pendingCode ? ' open' : ''}>
      <summary>Save from your browser${browsers.length ? ` <span class="rl-dim">· ${browsers.length} linked</span>` : ''}</summary>
      ${browsers.length ? `<ul class="rl-browsers">${browsers.map(b => `<li><span>${h(b.name)}</span><span class="rl-dim">${b.lastSeen ? 'last used ' + h(ago(b.lastSeen)) : 'linked ' + h(ago(b.created))}</span><button type="button" class="rl-small" data-unlink="${h(b.id)}">unlink</button></li>`).join('')}</ul>` : ''}
      <ol class="rl-steps">
        <li><a href="/api/reading/extension.zip" download="chattering-browser-extension.zip">Download the extension</a> and unzip it.</li>
        <li>In Chrome, Chromium, Edge or Brave, open <code>chrome://extensions</code>, turn on <i>Developer mode</i>, choose <i>Load unpacked</i> and pick the unzipped folder.</li>
        <li>Click the Chattering button in the toolbar (pin it), give it this address: <code class="rl-copy" title="Copy">${h(origin)}</code>, and approve the code it shows here.</li>
      </ol>
      <p class="rl-dim">Then one click, or <kbd>Alt+Shift+S</kbd>, saves the page you are on: a paper's PDF as your browser sees it (your library sign-ins work), an article without its clutter. The extension can only save to your reading list; unlink it here at any time.</p>
    </details>`;
  }
  function linkApprovalHtml() {
    const c = pendingCode;
    if (!c.info) return `<div class="rl-approve"><p>Looking up the code ${h(c.code)}…</p></div>`;
    if (c.info.error) return `<div class="rl-approve rl-approve-bad"><p>${h(c.info.error)}</p><button type="button" class="rl-small" data-code-clear>close</button></div>`;
    if (c.info.approved) return `<div class="rl-approve"><p>✓ <b>${h(c.info.name)}</b> is linked: its button saves to your reading list.</p><button type="button" class="rl-small" data-code-clear>close</button></div>`;
    return `<div class="rl-approve">
      <p><b>${h(c.info.name)}</b> asks to save pages to <b>your</b> reading list.</p>
      <p>Check that the extension shows <kbd>${h(c.info.code)}</kbd>. Linked, it can save pages and PDFs to your list and file them under your projects. It cannot open your conversations or your files.</p>
      <div class="rl-row-buttons"><button type="button" class="primary" data-code-approve>link it</button><button type="button" data-code-deny>this is not mine</button></div>
    </div>`;
  }
  function wireList() {
    const root = view().querySelector('.rl-list');
    if (!root) return;
    root.querySelector('#rdAdd').onsubmit = e => { e.preventDefault(); const v = root.querySelector('#rdAddUrl').value.trim(); if (v) saveUrl(v); };
    root.querySelector('#rdAddFile').onchange = e => { const files = [...e.target.files]; e.target.value = ''; savePdfs(files); };
    for (const b of root.querySelectorAll('[data-tab]')) b.onclick = () => { filters.tab = b.dataset.tab; saveFilters(); renderList(); };
    const sel = root.querySelector('#rdProject');
    if (sel) sel.onchange = () => { filters.project = sel.value; saveFilters(); renderList(); };
    const search = root.querySelector('#rdSearch');
    if (search) search.oninput = () => { filters.q = search.value; const keep = search.selectionStart; renderList(); const s = view().querySelector('#rdSearch'); if (s) { s.focus(); try { s.setSelectionRange(keep, keep); } catch {} } };
    for (const row of root.querySelectorAll('.rl-row')) {
      const id = row.dataset.id;
      row.addEventListener('click', e => {
        const b = e.target.closest('button');
        if (!b) return;
        e.preventDefault();
        if (b.dataset.file) return setProjects(id, [b.dataset.file]);
        if (b.dataset.act === 'done') return setState(id, 'done');
        if (b.dataset.act === 'undone') return setState(id, 'reading');
        if (b.dataset.act === 'projects') return pickProjects(id, b);
        if (b.dataset.act === 'more') return moreMenu(id, b);
      });
    }
    for (const b of root.querySelectorAll('[data-unlink]')) b.onclick = async () => {
      try { await post('/api/reading/unlink', { browser: b.dataset.unlink }); await load(true); renderList(); toast('Unlinked: that browser can no longer save here.'); } catch (e) { errToast(e.message); }
    };
    const copy = root.querySelector('.rl-copy');
    if (copy) copy.onclick = () => { navigator.clipboard?.writeText(copy.textContent).then(() => toast('Copied'), () => {}); };
    const approve = (deny) => async () => {
      try {
        await post('/api/reading/link', { code: pendingCode.code, deny });
        if (deny) { pendingCode = null; toast('Refused: that browser was not linked.'); call('replaceRoute', 'reading'); }
        else pendingCode.info = { ...pendingCode.info, approved: true };
        await load(true);
      } catch (e) { pendingCode.info = { error: e.message }; }
      renderList();
    };
    if (root.querySelector('[data-code-approve]')) root.querySelector('[data-code-approve]').onclick = approve(false);
    if (root.querySelector('[data-code-deny]')) root.querySelector('[data-code-deny]').onclick = approve(true);
    if (root.querySelector('[data-code-clear]')) root.querySelector('[data-code-clear]').onclick = () => { pendingCode = null; call('replaceRoute', 'reading'); renderList(); };
  }

  // A PDF dropped anywhere on the reading list's page is saved.
  document.addEventListener('dragover', e => { if (onPage() && screen && screen.kind === 'list' && [...(e.dataTransfer?.types || [])].includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  document.addEventListener('drop', e => {
    if (!(onPage() && screen && screen.kind === 'list')) return;
    const files = [...(e.dataTransfer?.files || [])].filter(f => /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name));
    if (!files.length) return;
    e.preventDefault();
    savePdfs(files);
  });

  // ---- saving from here -------------------------------------------------------------
  function filedWords(out) {
    if (out.again) return 'Already on your list: ' + out.item.title;
    if (out.filed && out.filed.length) return `Saved under ${out.filed.map(projectLabel).join(', ')}: ${out.item.title}`;
    return 'Saved to your inbox: ' + out.item.title;
  }
  async function saveUrl(url) {
    if (!/^https?:\/\//i.test(url)) return errToast('A web address starts with http:// or https://');
    try {
      const out = await post('/api/reading/save', { url, projects: filters.project && filters.project !== ':inbox' ? [filters.project] : [], savedFrom: 'Chattering (' + deviceName() + ')' });
      toast(filedWords(out));
      const input = view().querySelector('#rdAddUrl');
      if (input) input.value = '';
      await load(true);
      if (onPage() && screen && screen.kind === 'list') renderList();
    } catch (e) { errToast('Not saved: ' + e.message); }
  }
  async function savePdfs(files) {
    for (const f of files) {
      if (f.size > 200 * 1024 * 1024) { errToast(f.name + ' is larger than 200 MB'); continue; }
      try {
        const query = q({ title: f.name, from: 'Chattering (' + deviceName() + ')' });
        const extra = filters.project && filters.project !== ':inbox' ? '&project=' + encodeURIComponent(filters.project) : '';
        const out = await api('/api/reading/upload?' + query + extra, { method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, body: f });
        toast(filedWords(out));
      } catch (e) { errToast('Not saved: ' + f.name + ': ' + e.message); }
    }
    await load(true).catch(() => {});
    if (onPage() && screen && screen.kind === 'list') renderList();
  }

  // ---- changing an item -----------------------------------------------------------
  async function update(id, patch) {
    const out = await post('/api/reading/update', { id, ...patch });
    if (lib.data) { const i = lib.data.items.findIndex(x => x.id === id); if (i >= 0) lib.data.items[i] = out.item; }
    return out.item;
  }
  async function setState(id, state) {
    try {
      await update(id, { state });
      if (state === 'done') toast('Done: it moved to Done.');
      repaint(id);
    } catch (e) { errToast(e.message); }
  }
  async function setProjects(id, projects) {
    try { await update(id, { projects }); repaint(id); } catch (e) { errToast(e.message); }
  }
  function repaint(id) {
    if (!onPage() || !screen) return;
    if (screen.kind === 'list') renderList();
    else if (screen.kind === 'item' && screen.id === id) paintHead(screen);
  }

  // A small menu: projects to tick, the item's other actions.
  let popover = null;
  function closePopover() { if (popover) { popover.remove(); popover = null; document.removeEventListener('pointerdown', outside, true); } }
  function outside(e) { if (popover && !popover.contains(e.target)) closePopover(); }
  function openPopover(anchor, html, cls = '') {
    closePopover();
    popover = document.createElement('div');
    popover.className = 'rl-pop ' + cls;
    popover.innerHTML = html;
    document.body.append(popover);
    const r = anchor.getBoundingClientRect();
    const w = Math.min(340, innerWidth - 16);
    popover.style.width = w + 'px';
    popover.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.right - w)) + 'px';
    const below = r.bottom + 6, height = popover.offsetHeight;
    popover.style.top = (below + height > innerHeight - 8 && r.top - height - 6 > 8 ? r.top - height - 6 : below) + 'px';
    setTimeout(() => document.addEventListener('pointerdown', outside, true), 0);
    return popover;
  }
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && popover) { e.stopPropagation(); closePopover(); } }, true);

  function pickProjects(id, anchor) {
    const it = itemOf(id) || (screen && screen.item);
    if (!it || !lib.data) return;
    const chosen = new Set(it.projects);
    const sugg = (it.suggested || []).map(s => s.project);
    const all = lib.data.projects.map(p => p.name);
    const order = [...new Set([...it.projects, ...sugg, ...all])];
    const paint = filter => {
      const f = filter.trim().toLowerCase();
      const names = order.filter(n => !f || n.toLowerCase().includes(f) || projectLabel(n).toLowerCase().includes(f)).slice(0, 60);
      return names.map(n => `<label class="rl-pick"><input type="checkbox" value="${h(n)}"${chosen.has(n) ? ' checked' : ''}> <span>${h(projectLabel(n))}</span>${sugg.includes(n) && !chosen.has(n) ? ' <span class="rl-dim">suggested</span>' : ''}</label>`).join('') || '<p class="rl-dim">No project by that name.</p>';
    };
    const pop = openPopover(anchor, `<div class="rl-pop-title">For which projects?</div>
      <input type="search" class="rl-pick-filter" placeholder="Find a project" aria-label="Find a project">
      <div class="rl-pick-list">${paint('')}</div>
      <div class="rl-pop-foot"><span class="rl-dim">None: it stays in the inbox.</span><button type="button" class="primary rl-small" data-ok>done</button></div>`, 'rl-pop-projects');
    const list = pop.querySelector('.rl-pick-list');
    const input = pop.querySelector('.rl-pick-filter');
    input.oninput = () => { list.innerHTML = paint(input.value); };
    list.onchange = e => { const v = e.target.value; if (e.target.checked) chosen.add(v); else chosen.delete(v); };
    pop.querySelector('[data-ok]').onclick = () => { closePopover(); setProjects(id, [...chosen]); };
    if (!matchMedia('(pointer: coarse)').matches) input.focus();
  }
  function moreMenu(id, anchor) {
    const it = itemOf(id) || (screen && screen.item);
    if (!it) return;
    const pop = openPopover(anchor, `<div class="rl-menu" role="menu">
      ${it.url ? `<a role="menuitem" href="${h(it.url)}" target="_blank" rel="noopener noreferrer">Open the original</a>` : ''}
      ${it.files.pdf ? `<a role="menuitem" href="${h(fileUrl(it.id, it.files.marked ? 'paper.marked.pdf' : 'paper.pdf', { download: 1 }))}" download>Download the PDF${it.files.marked ? ' (with your marks)' : ''}</a>` : ''}
      <button type="button" role="menuitem" data-m="projects">Projects…</button>
      <button type="button" role="menuitem" data-m="ask">Ask an agent about it</button>
      <button type="button" role="menuitem" data-m="note">✎ Write a note about it</button>
      ${window.Beside ? '<button type="button" role="menuitem" data-m="beside">◨ Read it beside your work</button>' : ''}
      <button type="button" role="menuitem" data-m="state">${it.state === 'unread' ? 'Mark as begun' : 'Mark as not read yet'}</button>
      <button type="button" role="menuitem" data-m="path" title="${h(it.dir)}">Copy its folder (for an agent)</button>
      ${it.problem || it.kind === 'link' ? '<button type="button" role="menuitem" data-m="retry">Try fetching it again</button>' : ''}
      <button type="button" role="menuitem" data-m="remove" class="rl-danger">Remove from the list</button>
    </div>`, 'rl-pop-menu');
    pop.onclick = async e => {
      const b = e.target.closest('[data-m]');
      if (!b) return;
      closePopover();
      const m = b.dataset.m;
      if (m === 'projects') return pickProjects(id, anchor);
      if (m === 'ask') return askAgent(it, []);
      if (m === 'note') return writeNote(it);
      if (m === 'beside') return toBeside(it);
      if (m === 'state') return setState(id, it.state === 'unread' ? 'reading' : 'unread');
      if (m === 'path') return navigator.clipboard?.writeText(it.dir).then(() => toast('Copied: ' + it.dir), () => {});
      if (m === 'retry') { try { await post('/api/reading/retry', { id }); toast('Fetching it again…'); } catch (err) { errToast(err.message); } return; }
      if (m === 'remove') {
        try {
          await post('/api/reading/remove', { id });
          await load(true);
          toast('Removed (kept in the trash of your reading folder).');
          if (screen && screen.kind === 'item' && screen.id === id) open(null); else repaint(id);
        } catch (err) { errToast(err.message); }
      }
    };
  }

  // ---- one item -----------------------------------------------------------------------
  function disposeScreen() {
    closePopover();
    if (screen && screen.reader) { try { screen.reader.dispose(); } catch {} }
    screen = null;
  }
  async function showItem(id) {
    disposeScreen();
    call('markSettingsClosed');
    call('setRoute', 'reading', hashFor(id));
    const s = screen = { kind: 'item', id, reader: null, item: itemOf(id) };
    view().innerHTML = '<div class="empty">opening…</div>';
    try { await load(); } catch {}
    if (screen !== s) return;
    s.reader = mount(view(), id, { page: true, onItem: item => { s.item = item; } });
  }

  /**
   * One item's reader in `host`: the full page (opts.page) or beside a
   * conversation. Returns { dispose }.
   */
  function mount(host, id, { page = false, onItem = () => {} } = {}) {
    const r = { id, host, page, item: null, marks: null, disposed: false, cleanups: [], marksOpen: false };
    r.dispose = () => {
      if (r.disposed) return;
      r.disposed = true;
      try { r.flushPlace && r.flushPlace(); } catch {}
      for (const c of r.cleanups) { try { c(); } catch {} }
      closePopover();
    };
    host.innerHTML = `<div class="rl-view rl-item${page ? ' rl-item-page' : ' rl-item-beside'}">
      <div class="rl-item-head"></div>
      <div class="rl-item-body"><div class="rl-reader"><p class="rl-dim rl-msg">Opening…</p></div><aside class="rl-marks" hidden></aside></div>
    </div>`;
    r.el = host.querySelector('.rl-item');
    if (page) fitPage(r);
    (async () => {
      try {
        const d = await api('/api/reading/item?' + q({ id, article: 1 }));
        if (r.disposed) return;
        r.item = d.item; r.marks = d.marks; r.ink = d.ink || []; r.html = d.html || '';
        onItem(d.item);
        if (lib.data) { const i = lib.data.items.findIndex(x => x.id === id); if (i >= 0) lib.data.items[i] = d.item; }
        if (page) { screen.item = d.item; }
        paintHead(r);
        await paintBody(r);
        // A phone, a tablet: the reader takes the whole screen (design/113).
        if (page && autoFull() && r.item.kind !== 'link') openFull(r);
        if (r.item.state === 'unread') update(id, { state: 'reading' }).then(it => { r.item = it; paintHead(r); }).catch(() => {});
      } catch (e) {
        if (!r.disposed) r.el.querySelector('.rl-reader').innerHTML = `<p class="rl-msg rl-bad">${h(e.status === 404 ? 'This is no longer on your reading list.' : e.message)}</p>`;
      }
    })();
    return r;
  }
  // The full page fills the middle: the reader scrolls itself, so the
  // header and its buttons stay.
  function fitPage(r) {
    const v = view();
    const fit = () => {
      if (r.disposed || !r.el.isConnected) return;
      const cs = getComputedStyle(v);
      r.el.style.height = Math.max(320, v.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom)) + 'px';
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(v);
    r.cleanups.push(() => ro.disconnect());
  }

  function paintHead(r) {
    if (!r || r.disposed || !r.el) return;
    const it = r.item;
    const head = r.el.querySelector('.rl-item-head');
    if (!it || !head) return;
    const markN = markList(r).length;
    r.el.classList.toggle('rl-item-article', it.kind === 'article');
    head.innerHTML = `
      ${r.page ? '<a class="rl-back" href="#reading" title="Your reading list">‹ Reading</a>' : ''}
      <div class="rl-item-title">
        <h1>${r.page ? '' : `<a href="#${h(hashFor(it.id))}" title="Open it full page">`}${h(it.title)}${r.page ? '' : '</a>'}</h1>
        <div class="rl-item-meta">${h(metaWords(it))}${it.url ? `${metaWords(it) ? ' · ' : ''}<a href="${h(it.url)}" target="_blank" rel="noopener noreferrer">original</a>` : ''}${it.doi ? ` · <a href="https://doi.org/${h(it.doi)}" target="_blank" rel="noopener noreferrer">doi</a>` : ''}${it.retracted ? ' · <span class="rl-bad">retracted</span>' : ''}</div>
      </div>
      <div class="rl-item-actions">
        <span class="rl-row-projects">${projectsHtml(it)}</span>
        ${it.kind !== 'link' && window.ReadingReader ? '<button type="button" class="rl-small" data-a="full" title="Read it full screen, in pages cut for this screen; highlight and write on it (F)">⛶ read</button>' : ''}
        <button type="button" class="rl-small" data-a="projects" title="The projects it is for">projects</button>
        <button type="button" class="rl-small" data-a="marks" aria-expanded="${r.marksOpen}" title="Your highlights and notes">marks${markN ? ' ' + markN : ''}</button>
        <button type="button" class="rl-small" data-a="note" title="Write a note about it, by pen or keyboard">✎</button>
        <button type="button" class="rl-small${it.state === 'done' ? ' on' : ''}" data-a="done" title="${it.state === 'done' ? 'Done: back to To read' : 'Read: move it to Done'}">✓ done</button>
        <button type="button" class="rl-small" data-a="more" aria-haspopup="menu" title="More">⋯</button>
        <span class="rl-status" role="status"></span>
      </div>`;
    head.onclick = e => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.file) return setProjects(it.id, [b.dataset.file]).then(() => refreshItem(r));
      const a = b.dataset.a;
      if (a === 'projects') return pickProjectsFor(r, b);
      if (a === 'full') return openFull(r);
      if (a === 'marks') { r.marksOpen = !r.marksOpen; paintMarks(r); paintHead(r); return; }
      if (a === 'note') return writeNote(it);
      if (a === 'done') return update(it.id, { state: it.state === 'done' ? 'reading' : 'done' }).then(x => { r.item = x; paintHead(r); if (x.state === 'done') toast('Done: it moved to Done.'); }).catch(err => errToast(err.message));
      if (a === 'more') return moreMenu(it.id, b);
    };
  }
  function pickProjectsFor(r, anchor) {
    if (lib.data && !itemOf(r.item.id)) lib.data.items.push(r.item);
    pickProjects(r.item.id, anchor);
  }
  async function refreshItem(r) {
    try {
      const d = await api('/api/reading/item?' + q({ id: r.id }));
      if (r.disposed) return;
      const kindChanged = d.item.kind !== (r.item && r.item.kind) || (!!d.item.files.marked !== !!(r.item && r.item.files.marked) && r.item.kind !== 'pdf');
      // Marks made on another device: on the words too (not while words are selected here).
      const sig = m => JSON.stringify(((m && m.article) || []).map(x => [x.id, x.color, !!x.note]));
      const marksMoved = sig(d.marks) !== sig(r.marks);
      r.item = d.item; r.marks = d.marks; r.ink = d.ink || [];
      if (marksMoved && r.article && !selectionIn(r)) applyMarks(r);
      paintHead(r);
      paintMarks(r);
      if (kindChanged) {
        const a = await api('/api/reading/item?' + q({ id: r.id, article: 1 })); r.html = a.html || ''; await paintBody(r);
        // What was only an address has its paper now: on a phone, the reader opens on it.
        if (r.page && !r.disposed && r.item.kind !== 'link' && autoFull() && !ReadingReader.isOpen()) openFull(r);
      }
    } catch {}
  }
  const status = (r, text) => { const s = r.el && r.el.querySelector('.rl-status'); if (s) s.textContent = text || ''; };

  async function paintBody(r) {
    const box = r.el.querySelector('.rl-reader');
    for (const c of r.bodyCleanups || []) { try { c(); } catch {} }
    r.bodyCleanups = [];
    const it = r.item;
    if (it.kind === 'pdf') return paintPdf(r, box);
    if (it.kind === 'article') return paintArticle(r, box);
    // Only an address so far: its page is being fetched, or a browser here
    // takes the article out of it.
    box.innerHTML = `<div class="rl-link">
      <p>${it.pending ? 'Fetching this page…' : it.problem ? h(it.problem) : 'Only its address is saved.'}</p>
      ${it.url ? `<p><a href="${h(it.url)}" target="_blank" rel="noopener noreferrer">${h(it.url)}</a></p>` : ''}
      <p><button type="button" class="rl-small" data-fetch>Get its article now</button></p></div>`;
    box.querySelector('[data-fetch]').onclick = () => extractHere(r);
    if (!it.pending && !it.problem && it.url) extractHere(r);
  }
  // The page of a saved link, fetched by the server and taken apart here, in
  // the browser's own DOM (inert: a parsed document runs nothing).
  async function extractHere(r) {
    const box = r.el.querySelector('.rl-reader');
    box.querySelector('.rl-link p').textContent = 'Fetching this page…';
    try {
      const got = await post('/api/reading/fetch', { id: r.id });
      if (got.pdf) return refreshItem(r);
      await loadReadability();
      const doc = new DOMParser().parseFromString(got.html, 'text/html');
      const base = doc.createElement('base'); base.href = got.url; doc.head.prepend(base);
      const art = new window.Readability(doc, { charThreshold: 300 }).parse();
      if (!art || !art.content) throw new Error('No article could be found in this page. Open the original instead.');
      await post('/api/reading/article', { id: r.id, article: { title: art.title, byline: art.byline, excerpt: art.excerpt, siteName: art.siteName, content: art.content, textContent: art.textContent } });
      await refreshItem(r);
    } catch (e) { const p = box.querySelector('.rl-link p'); if (p) p.textContent = e.message; }
  }
  let readabilityLoading = null;
  function loadReadability() {
    if (window.Readability) return Promise.resolve();
    return readabilityLoading ||= new Promise((ok, no) => {
      const s = document.createElement('script');
      s.src = '/vendor/readability/0.6.0/Readability.js';
      s.onload = () => ok(); s.onerror = () => no(new Error('The article reader could not load.'));
      document.head.append(s);
    });
  }

  // ---- the paper: pdf.js, its own marking tools ------------------------------------------
  function paintPdf(r, box) {
    const it = r.item;
    // A phone, a tablet: the paper is read in the full-screen reader, cut
    // for the screen (design/113); this page only leads there.
    if (r.page && autoFull() && window.ReadingReader) {
      box.innerHTML = `<div class="rl-link"><p><button type="button" class="primary" data-read>Read it</button></p></div>`;
      box.querySelector('[data-read]').onclick = () => openFull(r);
      return;
    }
    // Here the paper is shown with its marks (the marked copy, written from
    // the marks kept beside it); marking is the full-screen reader's.
    const placed = ((r.marks && r.marks.pdf && r.marks.pdf.list) || []).some(m => m.rects) || (r.ink || []).some(x => x.page);
    const name = it.files.marked || placed ? 'paper.marked.pdf' : 'paper.pdf';
    const frame = document.createElement('iframe');
    frame.className = 'rl-pdf';
    frame.title = 'The paper: ' + it.title;
    frame.referrerPolicy = 'no-referrer';
    const query = new URLSearchParams({
      file: fileUrl(it.id, name, { v: Date.now() }),
      eink: eink() ? '1' : '0',
      page: String((it.place && it.place.page) || ''),
    });
    frame.src = '/vendor/pdfjs/6.3.289/web/viewer.html?' + query;
    box.replaceChildren(frame);
    let pages = (it.place && it.place.pages) || 0, page = (it.place && it.place.page) || 1, sent = page, timer = null;
    const sendPlace = () => {
      clearTimeout(timer); timer = null;
      if (!pages || page === sent) return;
      sent = page;
      update(it.id, { place: { page, pages, device: deviceName() } }).catch(() => {});
    };
    r.flushPlace = sendPlace;
    const onMessage = e => {
      if (r.disposed || e.origin !== location.origin || e.source !== frame.contentWindow || e.data?.type !== 'chattering:pdf') return;
      const d = e.data;
      if (d.error) return status(r, d.error);
      if (d.pages) { pages = d.pages; status(r, ''); if (!it.place || it.place.pages !== pages) update(it.id, { place: { page, pages, device: deviceName() } }).catch(() => {}); return; }
      if (d.page) { page = d.page; clearTimeout(timer); timer = setTimeout(sendPlace, 1500); if (pages && page >= pages && it.state !== 'done') offerDone(r); return; }
      if (d.marks === 'saving') return status(r, 'saving your marks…');
      if (d.marks === 'saved') { status(r, 'marks saved'); setTimeout(() => status(r, ''), 2500); setTimeout(() => refreshItem(r), 1500); return; }
      if (d.marks === 'failed') return status(r, '✗ ' + (d.error || 'marks not saved'));
    };
    window.addEventListener('message', onMessage);
    r.bodyCleanups.push(() => {
      window.removeEventListener('message', onMessage);
      // Marks not sent yet go before the frame does.
      sendPlace();
    });
    r.cleanups.push(() => { for (const c of r.bodyCleanups || []) { try { c(); } catch {} } r.bodyCleanups = []; });
    r.gotoPage = n => { try { frame.contentWindow.PDFViewerApplication.page = n; } catch {} };
    paintMarks(r);
  }
  function offerDone(r) {
    if (r.offered) return;
    r.offered = true;
    toast('The end. Done with it? Press ✓ done above.');
  }

  // ---- the article: cleaned, in reading type, marks on the words ---------------------------
  let purify = null;
  async function sanitizer() {
    if (purify) return purify;
    const mod = await import('/vendor/dompurify/3.4.15/purify.mjs');
    purify = mod.default;
    return purify;
  }
  // An article as it may be shown: what a site wrote is cleaned (no scripts,
  // styles, forms, frames), its pictures are the copies kept with it, its
  // links open outside.
  async function cleanArticle(it, html) {
    const DOMPurify = await sanitizer();
    const clean = DOMPurify.sanitize(html || '', {
      FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'iframe', 'object', 'embed', 'video', 'audio', 'svg', 'math', 'link', 'meta'],
      FORBID_ATTR: ['style', 'class', 'id', 'srcset', 'sizes', 'width', 'height', 'align', 'bgcolor', 'color'],
      ALLOW_DATA_ATTR: false, RETURN_DOM_FRAGMENT: true,
    });
    for (const img of clean.querySelectorAll('img')) {
      const src = img.getAttribute('src') || '';
      if (/^images\//.test(src)) img.setAttribute('src', fileUrl(it.id, src));
      else if (!/^https?:\/\//i.test(src)) img.remove();
      img.setAttribute('loading', 'lazy'); img.setAttribute('decoding', 'async'); img.referrerPolicy = 'no-referrer';
    }
    for (const a of clean.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href') || '';
      if (/^https?:\/\//i.test(href)) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
      else if (!href.startsWith('#')) a.removeAttribute('href');
    }
    return clean;
  }
  async function paintArticle(r, box) {
    const it = r.item;
    const clean = await cleanArticle(it, r.html);
    if (r.disposed) return;
    box.innerHTML = `<div class="rl-scroll"><article class="md rl-article" lang="${h(it.lang || '')}">
      <h1 class="rl-article-title">${h(it.title)}</h1>
      ${metaWords(it) ? `<p class="rl-article-meta">${h(metaWords(it))}</p>` : ''}
      <div class="rl-article-body"></div>
      <p class="rl-article-end"><button type="button" class="rl-small" data-end-done>${it.state === 'done' ? '✓ done' : '✓ Done with it'}</button></p>
    </article></div>`;
    const scroller = box.querySelector('.rl-scroll');
    const body = box.querySelector('.rl-article-body');
    body.append(clean);
    r.article = body;
    applyMarks(r);
    box.querySelector('[data-end-done]').onclick = () => update(it.id, { state: 'done' }).then(x => { r.item = x; paintHead(r); toast('Done: it moved to Done.'); }).catch(e => errToast(e.message));
    // Where the reader is: the share of the article scrolled past, kept a
    // moment after scrolling stops and when the reader closes.
    const frac = it.place && it.place.fraction;
    if (frac > 0.01) requestAnimationFrame(() => { scroller.scrollTop = frac * (scroller.scrollHeight - scroller.clientHeight); });
    let sent = frac || 0, timer = null;
    const sendPlace = () => {
      clearTimeout(timer); timer = null;
      const max = scroller.scrollHeight - scroller.clientHeight;
      if (max <= 0) return;
      const f = Math.round((scroller.scrollTop / max) * 1000) / 1000;
      if (Math.abs(f - sent) < 0.01) return;
      sent = f;
      update(it.id, { place: { fraction: f, device: deviceName() } }).catch(() => {});
    };
    r.flushPlace = sendPlace;
    const onScroll = () => { clearTimeout(timer); timer = setTimeout(sendPlace, 1500); };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    // Selecting words offers a highlight, a note, a question.
    const onSelect = () => setTimeout(() => offerOnSelection(r), 10);
    body.addEventListener('mouseup', onSelect);
    body.addEventListener('touchend', onSelect);
    body.addEventListener('keyup', onSelect);
    const onSelectionChange = () => { clearTimeout(r.selTimer); r.selTimer = setTimeout(() => offerOnSelection(r, { quiet: true }), 400); };
    document.addEventListener('selectionchange', onSelectionChange);
    body.addEventListener('click', e => { const m = e.target.closest('mark.rl-mark'); if (m && !String(getSelection())) markMenu(r, m.dataset.mark, m); });
    r.bodyCleanups.push(() => { scroller.removeEventListener('scroll', onScroll); document.removeEventListener('selectionchange', onSelectionChange); sendPlace(); hideSelBar(); });
    r.cleanups.push(() => { for (const c of r.bodyCleanups || []) { try { c(); } catch {} } r.bodyCleanups = []; });
    paintMarks(r);
  }

  // Text positions in the article: every text node with where it starts.
  function textIndex(root) {
    const out = [];
    let at = 0;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) { out.push({ node: n, start: at }); at += n.data.length; }
    return { nodes: out, text: out.map(x => x.node.data).join('') };
  }
  function offsetIn(index, node, offset) {
    if (node.nodeType !== 3) {
      // A boundary between elements: the first text node at or after it.
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      const child = node.childNodes[offset];
      let target = null;
      if (child) { if (child.nodeType === 3) target = child; else { const w = document.createTreeWalker(child, NodeFilter.SHOW_TEXT); target = w.nextNode(); } }
      if (!target) { let last = null; for (let n = walker.nextNode(); n; n = walker.nextNode()) last = n; if (last) { const hit = index.nodes.find(x => x.node === last); return hit ? hit.start + last.data.length : -1; } return -1; }
      const hit = index.nodes.find(x => x.node === target);
      return hit ? hit.start : -1;
    }
    const hit = index.nodes.find(x => x.node === node);
    return hit ? hit.start + offset : -1;
  }
  // Wrap [start, end) of the article's text in <mark>s (one per text node it crosses).
  function wrapRange(root, start, end, attrs) {
    const { nodes } = textIndex(root);
    for (const { node, start: s } of nodes) {
      const e = s + node.data.length;
      if (e <= start || s >= end) continue;
      if (node.parentElement && node.parentElement.closest('mark.rl-mark')) continue;
      let n = node;
      const from = Math.max(0, start - s), to = Math.min(node.data.length, end - s);
      if (to <= from || !n.data.slice(from, to).trim()) continue;
      if (from > 0) n = n.splitText(from);
      if (to - from < n.data.length) n.splitText(to - from);
      const m = document.createElement('mark');
      m.className = 'rl-mark rl-c-' + attrs.color + (attrs.note ? ' rl-has-note' : '');
      m.dataset.mark = attrs.id;
      if (attrs.note) m.title = attrs.note;
      n.parentNode.insertBefore(m, n);
      m.append(n);
    }
  }
  function unwrap(root) {
    for (const m of root.querySelectorAll('mark.rl-mark')) { const p = m.parentNode; while (m.firstChild) p.insertBefore(m.firstChild, m); m.remove(); p.normalize(); }
  }
  // Where a mark's words are now: the occurrence of its quote whose
  // neighbours best match the words saved around it.
  function locate(text, m) {
    const tries = [];
    let i = text.indexOf(m.quote);
    while (i >= 0 && tries.length < 50) { tries.push([i, m.quote.length]); i = text.indexOf(m.quote, i + 1); }
    if (!tries.length) {
      const words = m.quote.trim().split(/\s+/).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      if (!words.length || !words[0]) return null;
      const re = new RegExp(words.join('\\s+'), 'g');
      let mm;
      while ((mm = re.exec(text)) && tries.length < 50) tries.push([mm.index, mm[0].length]);
    }
    if (!tries.length) return null;
    const score = ([s, len]) => {
      let n = 0;
      const pre = text.slice(Math.max(0, s - (m.prefix || '').length), s), suf = text.slice(s + len, s + len + (m.suffix || '').length);
      for (let k = 1; k <= pre.length && pre[pre.length - k] === m.prefix[m.prefix.length - k]; k++) n++;
      for (let k = 0; k < suf.length && suf[k] === m.suffix[k]; k++) n++;
      return n;
    };
    return tries.sort((a, b) => score(b) - score(a))[0];
  }
  function applyMarks(r) {
    if (!r.article) return;
    unwrap(r.article);
    const list = (r.marks && r.marks.article) || [];
    const { text } = textIndex(r.article);
    r.lost = [];
    for (const m of list) {
      if (!m.quote) continue;
      const at = locate(text, m);
      if (!at) { r.lost.push(m.id); continue; }
      wrapRange(r.article, at[0], at[0] + at[1], m);
    }
  }
  function selectionIn(r) {
    const sel = getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount || !r.article) return null;
    const range = sel.getRangeAt(0);
    if (!r.article.contains(range.commonAncestorContainer)) return null;
    const index = textIndex(r.article);
    const start = offsetIn(index, range.startContainer, range.startOffset), end = offsetIn(index, range.endContainer, range.endOffset);
    if (start < 0 || end <= start) return null;
    const quote = index.text.slice(start, end);
    if (!quote.trim()) return null;
    return { range, start, end, quote, prefix: index.text.slice(Math.max(0, start - 32), start), suffix: index.text.slice(end, end + 32) };
  }
  let selBar = null;
  function hideSelBar() { if (selBar) { selBar.remove(); selBar = null; } }
  function offerOnSelection(r, { quiet = false } = {}) {
    if (r.disposed) return;
    const s = selectionIn(r);
    if (!s) { hideSelBar(); return; }
    if (quiet && selBar) return; // the bar is already there for this selection
    hideSelBar();
    selBar = document.createElement('div');
    selBar.className = 'rl-selbar';
    selBar.innerHTML = `<button type="button" data-s="mark">Highlight</button><button type="button" data-s="note">Note</button><button type="button" data-s="ask">Ask</button>`;
    document.body.append(selBar);
    const rect = s.range.getBoundingClientRect();
    const w = selBar.offsetWidth, hgt = selBar.offsetHeight;
    // Above the words (below them on a touch screen, out of the system's own menu).
    const touch = matchMedia('(pointer: coarse)').matches;
    let top = touch ? rect.bottom + 10 : rect.top - hgt - 8;
    if (top < 8) top = rect.bottom + 10;
    if (top + hgt > innerHeight - 8) top = Math.max(8, rect.top - hgt - 8);
    selBar.style.top = top + 'px';
    selBar.style.left = Math.max(8, Math.min(innerWidth - w - 8, rect.left + rect.width / 2 - w / 2)) + 'px';
    selBar.onpointerdown = e => e.preventDefault(); // keep the selection
    selBar.onclick = async e => {
      const b = e.target.closest('[data-s]');
      if (!b) return;
      const sel = selectionIn(r) || s;
      hideSelBar();
      getSelection().removeAllRanges();
      const base = { quote: sel.quote, prefix: sel.prefix, suffix: sel.suffix, color: 'yellow' };
      if (b.dataset.s === 'ask') return askAgent(r.item, [base]);
      const mark = await addMark(r, base);
      if (mark && b.dataset.s === 'note') { const el = r.article.querySelector(`mark[data-mark="${mark.id}"]`); if (el) markMenu(r, mark.id, el, { focusNote: true }); }
    };
  }
  async function addMark(r, mark) {
    try {
      const out = await post('/api/reading/mark', { id: r.id, op: { add: mark } });
      r.marks = out.marks;
      applyMarks(r); paintMarks(r); paintHead(r);
      return out.mark;
    } catch (e) { errToast('Not saved: ' + e.message); return null; }
  }
  function markMenu(r, markId, anchor, { focusNote = false } = {}) {
    const m = ((r.marks && r.marks.article) || []).find(x => x.id === markId);
    if (!m) return;
    const pop = openPopover(anchor, `<div class="rl-pop-title">“${h(m.quote.length > 120 ? m.quote.slice(0, 120) + '…' : m.quote)}”</div>
      <textarea class="rl-note" rows="4" placeholder="Your note on this (saved as you go)">${h(m.note || '')}</textarea>
      <div class="rl-pop-foot">
        <span class="rl-colors">${['yellow', 'green', 'pink', 'blue'].map(c => `<button type="button" class="rl-swatch rl-c-${c}${m.color === c ? ' on' : ''}" data-color="${c}" aria-label="${c}"></button>`).join('')}</span>
        <span><button type="button" class="rl-small" data-ask>Ask</button> <button type="button" class="rl-small rl-danger" data-remove>Remove</button></span>
      </div>`, 'rl-pop-mark');
    const ta = pop.querySelector('.rl-note');
    let saved = m.note || '', timer = null;
    const saveNote = async () => {
      clearTimeout(timer); timer = null;
      if (ta.value === saved) return;
      const note = ta.value;
      try { const out = await post('/api/reading/mark', { id: r.id, op: { change: { id: m.id, note } } }); saved = note; r.marks = out.marks; applyMarks(r); paintMarks(r); } catch (e) { errToast('Note not saved: ' + e.message); }
    };
    ta.oninput = () => { clearTimeout(timer); timer = setTimeout(saveNote, 800); };
    ta.onblur = saveNote;
    const obs = new MutationObserver(() => { if (!pop.isConnected) { obs.disconnect(); saveNote(); } });
    obs.observe(document.body, { childList: true });
    pop.onclick = async e => {
      const c = e.target.closest('[data-color]');
      if (c) { try { const out = await post('/api/reading/mark', { id: r.id, op: { change: { id: m.id, color: c.dataset.color } } }); r.marks = out.marks; applyMarks(r); for (const s of pop.querySelectorAll('.rl-swatch')) s.classList.toggle('on', s === c); } catch (err) { errToast(err.message); } return; }
      if (e.target.closest('[data-ask]')) { await saveNote(); closePopover(); return askAgent(r.item, [{ ...m, note: ta.value }]); }
      if (e.target.closest('[data-remove]')) {
        closePopover();
        try { const out = await post('/api/reading/mark', { id: r.id, op: { remove: m.id } }); r.marks = out.marks; applyMarks(r); paintMarks(r); paintHead(r); } catch (err) { errToast(err.message); }
      }
    };
    if (focusNote) ta.focus();
  }

  // ---- the marks, listed --------------------------------------------------------------------
  function markList(r) {
    if (!r.marks) return [];
    if (r.item && r.item.kind === 'pdf') return ((r.marks.pdf && r.marks.pdf.list) || []).map(m => ({ ...m, pdf: true }));
    return (r.marks.article || []).slice();
  }
  function paintMarks(r) {
    const aside = r.el && r.el.querySelector('.rl-marks');
    if (!aside) return;
    aside.hidden = !r.marksOpen;
    if (!r.marksOpen) return;
    const list = markList(r);
    // In the article's order.
    if (r.article && list.length && !list[0].pdf) {
      const order = new Map([...r.article.querySelectorAll('mark.rl-mark')].map((el, i) => [el.dataset.mark, i]).reverse());
      list.sort((a, b) => (order.get(a.id) ?? 1e9) - (order.get(b.id) ?? 1e9));
    }
    const pdf = r.item.kind === 'pdf';
    aside.innerHTML = `<div class="rl-marks-head"><b>Your marks</b><button type="button" class="rl-small" data-close aria-label="Close">✕</button></div>
      ${list.length ? `<ol class="rl-marks-list">${list.map((m, i) => `<li data-i="${i}" ${m.id ? `data-mark="${h(m.id)}"` : ''} tabindex="0">
        ${m.pdf ? `<span class="rl-dim">page ${m.page}${m.kind === 'ink' ? ', pen' : m.kind === 'highlight' ? '' : ', ' + h(m.kind)}</span>` : ''}
        ${m.quote || m.text ? `<q class="rl-c-${h(m.color || 'yellow')}">${h(m.quote || m.text)}</q>` : ''}
        ${m.note ? `<p>${h(m.note)}</p>` : ''}
        ${!m.pdf && (r.lost || []).includes(m.id) ? '<span class="rl-dim">(these words are no longer in the article)</span>' : ''}
      </li>`).join('')}</ol>`
      : `<p class="rl-dim">${pdf ? 'Mark the paper with the tools in its toolbar (highlight, pen, text). They are kept in a copy of the PDF, and listed here.' : 'Select words in the article to highlight them or write a note.'}</p>`}
      <div class="rl-marks-foot"><button type="button" class="rl-small" data-ask ${list.length ? '' : 'disabled'}>Ask an agent about these</button></div>`;
    aside.onclick = e => {
      if (e.target.closest('[data-close]')) { r.marksOpen = false; paintMarks(r); paintHead(r); return; }
      if (e.target.closest('[data-ask]')) return askAgent(r.item, list.map(m => ({ quote: m.quote || m.text, note: m.note, page: m.page })));
      const li = e.target.closest('li[data-i]');
      if (!li) return;
      const m = list[Number(li.dataset.i)];
      if (m.pdf && r.gotoPage) return r.gotoPage(m.page);
      const el = m.id && r.article && r.article.querySelector(`mark[data-mark="${m.id}"]`);
      if (el) { el.scrollIntoView({ block: 'center', behavior: eink() ? 'auto' : 'smooth' }); el.classList.add('rl-flash'); setTimeout(() => el.classList.remove('rl-flash'), 1200); }
    };
  }

  // ---- the full-screen reader (reading-reader.js, design/113) ------------------------------
  const autoFull = () => {
    if (!window.ReadingReader) return false;
    const form = document.documentElement.dataset.form;
    return form === 'eink' || form === 'phone' || matchMedia('(pointer: coarse)').matches;
  };
  // Opened from elsewhere to be read now (a reference in a conversation, citations.js):
  // where to go back to when the reader closes.
  let cameFrom = null;
  function read(id) { cameFrom = { id }; open(id); }
  function openFull(r) {
    if (!window.ReadingReader || !r.item || r.item.kind === 'link') return;
    const auto = r.page && autoFull();
    ReadingReader.open({ id: r.id, item: r.item, marks: r.marks, ink: r.ink || [], html: r.html || '' }, {
      onClose() {
        if (r.disposed) return;
        // On a phone the reader was the page: closing it goes back to the list,
        // or to the conversation whose reference led here (read()).
        if (auto && screen && screen.kind === 'item' && screen.id === r.id && onPage()) {
          if (cameFrom && cameFrom.id === r.id) { cameFrom = null; history.back(); return; }
          call('replaceRoute', 'reading'); showList(); return;
        }
        refreshItem(r).then(() => { if (!r.disposed && r.item.kind === 'pdf') paintBody(r); });
      },
    });
  }
  document.addEventListener('keydown', e => {
    if (e.key !== 'f' || e.ctrlKey || e.metaKey || e.altKey || !onPage() || !screen || screen.kind !== 'item' || !screen.reader || !screen.reader.item) return;
    if (e.target.closest && e.target.closest('input, textarea, select, [contenteditable]')) return;
    if (window.ReadingReader && ReadingReader.isOpen()) return;
    e.preventDefault(); openFull(screen.reader);
  });

  // ---- a note about it; asking an agent; beside --------------------------------------------
  async function writeNote(it) {
    const now = new Date();
    const kind = window.Notes && Notes.defaultKind ? Notes.defaultKind() : 'text';
    try {
      const out = await post('/api/reading/note', { id: it.id, kind, when: now.getTime(), tzOffset: now.getTimezoneOffset(), title: 'Notes on ' + it.title });
      if (typeof OpenFiles !== 'undefined') OpenFiles.keep(out.path, it.projects[0] || '', 'pin');
      // Beside the paper where there is room; full page on a phone.
      const narrow = typeof phoneShellOn === 'function' && phoneShellOn();
      if (window.Beside && !narrow && viewKind === 'reading') Beside.open({ kind: 'document', path: out.path, title: 'Notes on ' + it.title, project: it.projects[0] || null }, { origin: 'middle' });
      else if (typeof openLiveFile === 'function') openLiveFile(out.path, { project: it.projects[0] || null, back: typeof currentHash !== 'undefined' ? currentHash : null });
    } catch (e) { errToast('No note made: ' + e.message); }
  }
  // A new conversation in the item's project, its first message prepared:
  // what the item is, where its files are, the marks in question.
  function askAgent(it, marks) {
    const proj = it.projects[0] || '';
    const info = proj ? projectInfo(proj) : null;
    const lines = [`About "${it.title}"${it.doi ? ' (doi:' + it.doi + ')' : it.url ? ' (' + it.url + ')' : ''}, on my reading list.`,
      `Its folder: ${it.dir} (${[it.files.pdf && (it.files.marked ? 'paper.marked.pdf with my marks' : 'paper.pdf'), it.files.markdown && 'article.md', 'notes.md: my highlights and notes'].filter(Boolean).join(', ')}).`, ''];
    for (const m of marks || []) {
      if (m.quote) lines.push(`> ${String(m.quote).replace(/\n+/g, ' ')}${m.page ? ` (page ${m.page})` : ''}`);
      if (m.note) lines.push(`My note: ${m.note}`);
      lines.push('');
    }
    lines.push('');
    const text = lines.join('\n').replace(/\n{3,}/g, '\n\n');
    if (typeof startDraftIn !== 'function') return errToast('A new conversation cannot start from here.');
    startDraftIn(info && info.cwd ? info.cwd : '', { text });
  }
  function toBeside(it) {
    if (!window.Beside) return;
    Beside.open({ kind: 'reading', id: it.id, title: it.title }, { origin: 'middle' });
    if (typeof Beside.shown === 'function' && !Beside.shown() && typeof Beside.toggle === 'function') Beside.toggle();
  }

  // ---- live: another device saved, marked, moved -------------------------------------------
  let changedTimer = null;
  function changed(ev) {
    lib.at = 0;
    window.dispatchEvent(new CustomEvent('chattering:reading-list', { detail: ev || null }));
    clearTimeout(changedTimer);
    changedTimer = setTimeout(async () => {
      if (!onPage() || !screen) { if (lib.data) load(true).catch(() => {}); return; }
      if (screen.kind === 'list') { try { await load(true); } catch { return; } if (onPage() && screen && screen.kind === 'list') renderList(); }
      else if (screen.kind === 'item' && screen.reader && (!ev || !ev.id || ev.id === screen.id)) { load(true).catch(() => {}); refreshItem(screen.reader); }
    }, 400);
    for (const r of besideReaders) if (!r.disposed && (!ev || !ev.id || ev.id === r.id)) refreshItem(r);
    if (window.ReadingReader) ReadingReader.changed(ev);
  }

  // Beside (design/104): the same reader in the right column.
  const besideReaders = new Set();
  function mountBeside(host, spec) {
    for (const r of besideReaders) if (r.host === host) { r.dispose(); besideReaders.delete(r); }
    load().catch(() => {});
    const r = mount(host, spec.id, { page: false });
    besideReaders.add(r);
    const dispose = r.dispose;
    r.dispose = () => { dispose(); besideReaders.delete(r); };
    return r.dispose;
  }

  // ---- shared from another app (Android's Share → Chattering) ------------------------
  // The app keeps what was shared until this page takes it: a link (in the
  // shared text) is saved by its address; a PDF is read from the app in
  // pieces and saved whole. Then the list shows it.
  let sharing = false;
  async function takeShared() {
    const app = window.ChatteringApp;
    if (sharing || !app || typeof app.takeShared !== 'function') return;
    let s = null;
    try { const raw = app.takeShared(); s = raw ? JSON.parse(raw) : null; } catch { s = null; }
    if (!s) return;
    sharing = true;
    try {
      const file = s.file;
      if (file && (/pdf/i.test(file.type || '') || /\.pdf$/i.test(file.name || ''))) {
        toast('Saving ' + (file.name || 'the PDF') + ' to your reading list…');
        const parts = [];
        let at = 0;
        for (;;) {
          const b64 = app.sharedFileChunk(at, 1024 * 1024);
          if (!b64) break;
          const bin = atob(b64), bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          parts.push(bytes); at += bytes.length;
          if (at > 200 * 1024 * 1024) throw new Error('larger than 200 MB');
        }
        try { app.releaseShared(); } catch {}
        if (!at) throw new Error('the app that shared it gave nothing to read');
        const out = await api('/api/reading/upload?' + q({ title: file.name || s.subject || 'shared.pdf', from: 'Share on the ' + deviceName() }),
          { method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, body: new Blob(parts, { type: 'application/pdf' }) });
        toast(filedWords(out));
      } else if (file) {
        try { app.releaseShared(); } catch {}
        throw new Error('only links and PDFs go to the reading list');
      } else {
        const text = String(s.text || '');
        const url = (text.match(/https?:\/\/[^\s<>"']+/) || [])[0];
        if (!url) throw new Error('there is no link in what was shared');
        const title = String(s.subject || text.replace(url, '')).replace(/\s+/g, ' ').trim().slice(0, 300);
        const out = await post('/api/reading/save', { url: url.replace(/[).,;]+$/, ''), title, savedFrom: 'Share on the ' + deviceName() });
        toast(filedWords(out));
      }
      await load(true).catch(() => {});
      if (location.hash !== '#reading') location.hash = '#reading'; else if (onPage() && screen && screen.kind === 'list') renderList();
    } catch (e) { errToast('Not saved to Reading: ' + e.message); }
    finally { sharing = false; }
  }
  window.chatteringShared = () => { setTimeout(takeShared, 0); };
  window.addEventListener('load', () => setTimeout(takeShared, 600));

  window.ReadingUI = {
    dispatch, describe, open, read, changed, mountBeside, hashFor, takeShared,
    isLoaded: () => Boolean(lib.data),
    /** The person's reading list as last read (a promise; rejects for someone who has none). */
    library: force => load(!!force),
    currentId: () => (screen && screen.kind === 'item' ? screen.id : ''),
    /** Leaving the page: the reader saves where it was and its marks. */
    leave() { if (screen && !onPage()) disposeScreen(); },
    keyHelp: ['R', 'your reading list: papers and articles you saved'],
    // What the full-screen reader is built from (reading-reader.js).
    kit: { h, api, post, q, fileUrl, update, toast, errToast, eink, deviceName, metaWords, textIndex, locate, applyMarks, addMark, markMenu, offerOnSelection, hideSelBar,
      selectionIn, openPopover, closePopover, moreMenu, askAgent, cleanArticle, writeNote },
  };
  // The middle moved elsewhere: the reader there lets go.
  window.addEventListener('chattering:route', () => { if (screen && !onPage()) disposeScreen(); });
})();
