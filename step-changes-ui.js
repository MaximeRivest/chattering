// Files a conversation's steps changed, read where they changed (design/88).
//
// Under each box of steps: one row per file (new, changed, deleted), its
// folder and lines added and removed. A row opens the change right there,
// in the conversation: a diff for a changed file, the file itself to read
// for a new one (a Markdown file as a page), a picture as a picture.
// Inside the box, each step's own files carry the same card for that one
// step. Nothing opens by itself.
//
// The list comes from /api/conversation/changes (step-changes.js): the
// steps' saved snapshots when there are some, else what the conversation
// recorded. Rows the transcript already knows (edit and write tools) are
// drawn at once, before the answer, so the page does not jump.
(function () {
  'use strict';
  const KIND = {
    added: ['A', 'new file'], modified: ['M', 'changed'], deleted: ['D', 'deleted'], written: ['W', 'written (whether it existed before is not on record)'],
  };
  const CONTEXT = 3;          // unchanged lines kept around a change
  const FIRST_ROWS = 400;     // rows of a diff drawn before "show more"
  const READ_FIRST = 60;      // lines of a new file shown before "show all"
  const READ_MAX = 5000;      // lines drawn at most; the rest opens the file
  const LINE_MAX = 2000;      // characters of one line drawn

  const data = new Map();     // key → { groups: Map(sig → group), steps: Map(call → files), known: Map(sig → paths) }
  const cards = new Map();    // key → Map(cardId → state)
  const contents = new Map(); // key \0 cardId → content (a few dozen kept)
  const inflight = new Map(); // key → Promise
  const retries = new Map();

  const e = s => (typeof esc === 'function' ? esc(s) : String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]));
  const sigOf = calls => calls.join(',');
  // A newline apart: HTML attributes keep it (a NUL would become U+FFFD).
  const cardId = (calls, path) => sigOf(calls) + '\n' + path;
  const store = key => { let d = data.get(key); if (!d) { d = { groups: new Map(), steps: new Map(), known: new Map() }; data.set(key, d); } return d; };
  const openOf = key => { let m = cards.get(key); if (!m) { m = new Map(); cards.set(key, m); } return m; };
  function remember(key, id, value) {
    contents.set(key + '\0' + id, value);
    while (contents.size > 40) contents.delete(contents.keys().next().value);
  }
  const baseName = p => String(p).split(/[\\/]/).pop();

  // ---- rows ----
  function countHtml(f) {
    if (f.pending) return '';
    if (f.image) return '<span class="sc-n"><span class="sc-meta">picture</span></span>';
    if (f.audio) return '<span class="sc-n"><span class="sc-meta">audio</span></span>';
    if (f.binary) return '<span class="sc-n"><span class="sc-meta">binary</span></span>';
    if (f.add == null && f.del == null) return '';
    if (f.kind === 'added' || f.kind === 'written') return `<span class="sc-n"><span class="sc-add">+${f.add ?? 0}</span></span>`;
    if (f.kind === 'deleted') return `<span class="sc-n"><span class="sc-del">−${f.del ?? 0}</span></span>`;
    return `<span class="sc-n"><span class="sc-add">+${f.add ?? 0}</span><span class="sc-del">−${f.del ?? 0}</span></span>`;
  }
  function tagsHtml(f, quiet = false) {
    const t = [];
    if (f.how === 'command') t.push('<span class="sc-tag" title="Read from the command, not observed: this is the file as it is now">from the command</span>');
    if (f.how === 'observed' && !quiet) t.push('<span class="sc-tag sc-quiet" title="The step did not name this file; comparing the folder before and after it shows the change">found</span>');
    if (f.shared) t.push('<span class="sc-tag sc-warn" title="Another conversation changed this file at the same time">also edited elsewhere</span>');
    if (f.steps > 1) t.push(`<span class="sc-tag sc-quiet" title="Changed by ${f.steps} steps; this is the change of all of them together">${f.steps} steps</span>`);
    return t.join('');
  }
  function rowTitle(f) {
    const how = { named: 'Seen before and after the step', observed: 'Found by comparing the folder before and after the step', recorded: 'As the edit tool recorded it', command: 'Read from the command; not observed' }[f.how] || '';
    return `${f.path}\n${(KIND[f.kind] || KIND.modified)[1]}${how ? ' · ' + how : ''}\nClick: read the change here · Shift-click: full page`;
  }
  function rowHtml(key, calls, f, open, depth = 0, inTree = false, quiet = false) {
    const [letter] = KIND[f.kind] || ['·'];
    const id = cardId(calls, f.path);
    return `<li class="sc-item" data-sc-path="${e(f.path)}">` +
      `<button type="button" class="sc-row${f.pending ? ' sc-wait' : ''}" data-file-diff="${e(f.path)}" data-file-call="${e(calls[calls.length - 1] || '')}" data-sc-calls="${e(sigOf(calls))}" aria-expanded="${open ? 'true' : 'false'}" title="${e(rowTitle(f))}"${depthAttr(depth)}>` +
      `<span class="sc-caret" aria-hidden="true"></span><span class="sc-kind" data-kind="${e(f.kind || '')}" aria-label="${e((KIND[f.kind] || ['', ''])[1])}">${f.pending ? '·' : letter}</span>` +
      `<span class="sc-name">${e(f.name || baseName(f.path))}</span>${inTree ? '' : `<span class="sc-dir">${e(f.dir || '')}</span>`}${tagsHtml(f, quiet)}${countHtml(f)}</button>` +
      (open ? cardShellHtml(key, id) : '') + '</li>';
  }
  const depthAttr = depth => depth ? ` style="--sc-depth:${depth}"` : '';

  // ---- long lists (design/88, "A long list") ----
  // Up to FLAT_MAX files: one row each, as always. Past it, files the steps
  // named stay on top as rows and the files only found by comparing the
  // folder fold under one line; files sit in their folders, a folder's rows
  // drawn only once it is open. Folders open by themselves, widest first,
  // while the list stays within BUDGET rows; whatever a person opens or
  // closes stays so (per box, so a box still growing keeps it).
  const FLAT_MAX = 12;    // files listed one per row, whatever their folders
  const BUDGET = 12;      // rows a long list shows before anything is pressed
  const LEVEL_MAX = 20;   // entries of one folder drawn before "show more"
  const MORE_STEP = 200;  // entries each "show more" adds
  const folds = new Map(); // key → Map(fold id → true/false open; fold id + '\n+' → entries shown)
  const foldsOf = key => { let m = folds.get(key); if (!m) { m = new Map(); folds.set(key, m); } return m; };
  const foldId = (calls, section, dir) => `${calls[0] || ''}\n${section}\n${dir}`;
  const plural = (n, one, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;
  const KIND_WORD = { added: 'new', modified: 'changed', deleted: 'deleted', written: 'written' };

  function tally(t, f) {
    t.count++;
    t.kinds[f.kind || 'modified'] = (t.kinds[f.kind || 'modified'] || 0) + 1;
    if (f.add != null) t.add += f.add;
    if (f.del != null) t.del += f.del;
    if (f.how !== 'observed') t.named++;
    if (f.shared) t.shared++;
    if (f.open) t.open++;
  }
  const blank = (name, dir) => ({ name, dir, files: [], dirs: new Map(), count: 0, kinds: {}, add: 0, del: 0, named: 0, shared: 0, open: 0 });
  /** Lines added and removed in many files together. */
  const sumHtml = t => !t.add && !t.del ? '' : countHtml({ kind: t.del ? (t.add ? 'modified' : 'deleted') : 'added', add: t.add, del: t.del });
  function summaryOf(files) { const t = blank('', ''); for (const f of files) tally(t, f); return t; }

  /** Files in their folders; a folder holding only one folder is drawn as one (a/b/c/). */
  function treeOf(files) {
    const root = blank('', '');
    for (const f of files) {
      const dir = f.dir || '';
      const parts = dir.split('/').filter(Boolean);
      if (dir.startsWith('/') && parts.length) parts[0] = '/' + parts[0];
      let n = root, at = '';
      tally(n, f);
      for (const part of parts) {
        at += part + '/';
        let c = n.dirs.get(part);
        if (!c) { c = blank(part + '/', at); n.dirs.set(part, c); }
        n = c; tally(n, f);
      }
      n.files.push(f);
    }
    (function compact(n) {
      for (const [k, c] of [...n.dirs]) {
        let m = c;
        while (!m.files.length && m.dirs.size === 1) { const only = m.dirs.values().next().value; only.name = m.name + only.name; m = only; }
        n.dirs.set(k, m);
        compact(m);
      }
    })(root);
    return root;
  }
  const entriesOf = n => [...[...n.dirs.values()].sort((a, b) => a.name.localeCompare(b.name)), ...n.files];
  /** How many of a folder's entries are drawn: a few hidden are not worth a button. */
  function shownOf(state, id, entries) {
    const want = state.get(id + '\n+') || LEVEL_MAX;
    let cut = entries.length > want + 5 ? want : entries.length;
    // A file whose change is open is always drawn.
    for (let i = cut; i < entries.length; i++) if (entries[i].open) cut = i + 1;
    return cut;
  }

  /**
   * The folders that open by themselves: nearest first, while the list fits
   * in BUDGET rows. A folder alone where it is always opens: closed, it would
   * only cost a press and hide nothing worth hiding.
   */
  function autoOpen(ctx, section, root, start) {
    const state = foldsOf(ctx.key), open = new Set();
    const cost = n => {
      const entries = entriesOf(n), cut = shownOf(state, foldId(ctx.calls, section, n.dir), entries);
      const inner = entries.slice(0, cut).filter(x => x.dirs);
      return [cut + (cut < entries.length ? 1 : 0), inner.map(x => [x, entries.length === 1])];
    };
    let [rows, queue] = cost(root);
    rows += start;
    while (queue.length) {
      const [n, alone] = queue.shift(), [k, inner] = cost(n);
      if (!alone && rows + k > BUDGET) continue;
      open.add(n.dir); rows += k; queue.push(...inner);
    }
    return open;
  }
  function folderHtml(ctx, section, n, depth, auto, quiet) {
    const state = foldsOf(ctx.key), id = foldId(ctx.calls, section, n.dir);
    const open = state.has(id) ? state.get(id) : (auto.has(n.dir) || n.open > 0);
    const kinds = Object.keys(n.kinds), allFound = !n.named && !quiet;
    const what = kinds.length === 1 ? plural(n.count, `${KIND_WORD[kinds[0]] || ''} file`.trim()) : plural(n.count, 'file');
    const inside = n.dirs.size ? ` · ${plural(n.dirs.size, 'folder')}` : '';
    const lines = kinds.length > 1 ? Object.entries(n.kinds).map(([k, c]) => `${c.toLocaleString()} ${KIND_WORD[k] || k}`).join(', ') : '';
    const title = `${n.dir}\n${plural(n.count, 'file')}${lines ? ': ' + lines : ''}${inside}\n${open ? 'Press to fold' : 'Press to see them'}`;
    return `<li class="sc-item sc-folder-item"><button type="button" class="sc-row sc-folder" data-sc-fold="${e(id)}" aria-expanded="${open}" title="${e(title)}"${depthAttr(depth)}>` +
      `<span class="sc-caret" aria-hidden="true"></span><span class="sc-kind" data-kind="${kinds.length === 1 ? e(kinds[0]) : ''}" aria-hidden="true">${kinds.length === 1 ? (KIND[kinds[0]] || ['·'])[0] : '·'}</span>` +
      `<span class="sc-name">${e(n.name)}</span><span class="sc-dir">${e(what + inside)}</span>` +
      (allFound ? '<span class="sc-tag sc-quiet" title="The steps did not name these files; comparing the folder before and after them shows the changes">found</span>' : '') +
      (n.shared ? `<span class="sc-tag sc-warn" title="Another conversation changed ${n.shared === 1 ? 'one of these files' : n.shared + ' of these files'} at the same time">also edited elsewhere</span>` : '') +
      sumHtml(n) + '</button>' +
      (open ? `<ul class="sc-list">${entriesHtml(ctx, section, n, depth + 1, auto, quiet || allFound)}</ul>` : '') + '</li>';
  }
  function entriesHtml(ctx, section, n, depth, auto, quiet) {
    const state = foldsOf(ctx.key), id = foldId(ctx.calls, section, n.dir);
    const entries = entriesOf(n), cut = shownOf(state, id, entries);
    let out = entries.slice(0, cut).map(x => x.dirs ? folderHtml(ctx, section, x, depth, auto, quiet)
      : rowHtml(ctx.key, ctx.calls, x, x.open, depth, true, quiet)).join('');
    if (cut < entries.length) {
      const left = entries.length - cut, next = Math.min(left, MORE_STEP);
      out += `<li class="sc-item"><button type="button" class="sc-row sc-rest" data-sc-rest="${e(id)}" data-sc-shown="${cut + next}"${depthAttr(depth)}>` +
        `<span class="sc-caret" aria-hidden="true"></span><span class="sc-name">${next === left ? `show the other ${left.toLocaleString()}` : `show ${next.toLocaleString()} more of ${left.toLocaleString()}`}</span></button></li>`;
    }
    return out;
  }
  /** Files as rows, or in their folders when there are many. */
  function filesHtml(ctx, section, files, depth = 0, start = 0) {
    // Under "found in the folder", every file was found: no need to say it on each.
    const quiet = section === 'found';
    if (files.length <= FLAT_MAX) return files.map(f => rowHtml(ctx.key, ctx.calls, f, f.open, depth, false, quiet)).join('');
    const root = treeOf(files);
    return entriesHtml(ctx, section, root, depth, autoOpen(ctx, section, root, start), quiet);
  }
  /** One line standing for many files, opened on a press. */
  function foldHtml(ctx, section, files, label, title, cls) {
    if (!files.length) return '';
    const state = foldsOf(ctx.key), id = foldId(ctx.calls, section, '');
    const t = summaryOf(files);
    const open = state.has(id) ? state.get(id) : t.open > 0;
    return `<li class="sc-item sc-fold ${cls}"><button type="button" class="sc-row sc-group" data-sc-fold="${e(id)}" aria-expanded="${open}" title="${e(title)}">` +
      `<span class="sc-caret" aria-hidden="true"></span><span class="sc-name">${e(label)}</span>` +
      (t.shared ? '<span class="sc-tag sc-warn" title="Another conversation changed some of these files at the same time">also edited elsewhere</span>' : '') +
      sumHtml(t) + '</button>' +
      (open ? `<ul class="sc-list">${filesHtml(ctx, section, files, 1)}</ul>` : '') + '</li>';
  }
  function listHtml(key, calls, g) {
    const opened = openOf(key);
    const mark = f => ({ ...f, open: opened.has(cardId(calls, f.path)) });
    const files = g.files.map(mark), during = (g.during || []).map(mark);
    const main = files.filter(f => !f.scratch), scratch = files.filter(f => f.scratch);
    const ctx = { key, calls };
    // A long list: what the steps named first; what they only left behind, folded.
    const named = main.filter(f => f.how !== 'observed'), found = main.filter(f => f.how === 'observed');
    const split = main.length > FLAT_MAX && named.length && found.length;
    return (split ? filesHtml(ctx, 'main', named) +
        foldHtml(ctx, 'found', found, `${plural(found.length, 'more file')} found in the folder`,
          'The steps did not name these files; comparing the folder before and after them shows the changes (a program they ran made or changed them)', 'sc-found')
      : filesHtml(ctx, 'main', main)) +
      foldHtml(ctx, 'scratch', scratch, `${plural(scratch.length, 'temporary file')}`, 'Files in a temporary folder outside the project: the agent\u2019s scratch work', 'sc-scratch') +
      foldHtml(ctx, 'during', during, `${plural(during.length, 'file')} also changed while this ran`,
        'Other work ran in the same folder at the same time; these changes may not be these steps\u2019', 'sc-during');
  }

  /** The list under one box of steps. known: paths its edit and write tools name. */
  function stripHtml(key, calls, known = []) {
    const d = store(key), sig = sigOf(calls);
    if (known.length) d.known.set(sig, known);
    const shown = shownGroup(key, sig);
    const empty = !shown.files.length && !(shown.during || []).length;
    return `<section class="sc-strip" data-sc-key="${e(key)}" data-sc-calls="${e(sig)}" aria-label="Files these steps changed"${empty ? ' hidden' : ''}><ul class="sc-list">${empty ? '' : listHtml(key, calls, shown)}</ul></section>`;
  }
  /** A box's list, or the files its edit and write steps name while it is asked for. */
  function shownGroup(key, sig) {
    const d = store(key);
    return d.groups.get(sig) || { files: (d.known.get(sig) || []).map(p => ({ path: p, name: baseName(p), dir: '', pending: true })), during: [] };
  }

  /** A folder, a fold or "show more" was pressed: draw the list again, focus where it was. */
  function onListPress(ev) {
    const b = ev.target.closest?.('button[data-sc-fold], button[data-sc-rest]');
    const strip = b?.closest('.sc-strip');
    if (!strip) return;
    ev.preventDefault();
    const key = strip.dataset.scKey, state = foldsOf(key);
    let focus;
    if (b.dataset.scFold) {
      state.set(b.dataset.scFold, b.getAttribute('aria-expanded') !== 'true');
      focus = `[data-sc-fold="${CSS.escape(b.dataset.scFold)}"]`;
    } else {
      state.set(b.dataset.scRest + '\n+', Number(b.dataset.scShown));
      // The first newly drawn entry takes the focus, where the button was.
      const li = b.closest('li'), prev = li.previousElementSibling?.querySelector(':scope > button');
      focus = prev ? (prev.dataset.scFold ? `[data-sc-fold="${CSS.escape(prev.dataset.scFold)}"]` : `[data-sc-path="${CSS.escape(prev.dataset.fileDiff)}"] > button`) : null;
      focus = focus && { after: focus };
    }
    paintStrip(strip, key);
    if (focus?.after) {
      const at = strip.querySelector(focus.after)?.closest('li')?.nextElementSibling?.querySelector(':scope > button');
      at?.focus({ preventScroll: true });
    } else if (focus) strip.querySelector(focus)?.focus({ preventScroll: true });
  }
  if (typeof document !== 'undefined') document.addEventListener('click', onListPress);

  /** A step's own files, on its line inside the box (shell and other tools). */
  function chipsHtml(key, call) {
    const files = store(key).steps.get(call) || [];
    return `<span class="sc-chips" data-sc-key="${e(key)}" data-sc-call="${e(call)}">${files.map(f => chipHtml(call, f)).join('')}</span>`;
  }
  function chipHtml(call, f) {
    const [letter] = KIND[f.kind] || ['·'];
    return `<button type="button" class="sc-chip" data-file-diff="${e(f.path)}" data-file-call="${e(call)}" data-sc-calls="${e(call)}" title="${e(rowTitle(f))}"><span class="sc-kind" data-kind="${e(f.kind)}">${letter}</span>${e(f.name)}${countHtml(f)}</button>`;
  }
  /** Lines added and removed, beside an edit step's file name. */
  function countSlot(key, call, path) {
    const f = (store(key).steps.get(call) || []).find(x => x.path === path);
    return `<span class="sc-count" data-sc-key="${e(key)}" data-sc-count="${e(call)}" data-sc-path="${e(path)}">${f ? countHtml(f) : ''}</span>`;
  }

  // ---- asking the server ----
  function groupsOn(root, key) {
    const out = new Map();
    for (const s of root.querySelectorAll('.sc-strip')) if (s.dataset.scKey === key) out.set(s.dataset.scCalls, s.dataset.scCalls.split(',').filter(Boolean));
    return out;
  }
  // The page may be redrawn while an answer is on its way (a conversation
  // renders in stages): what arrives is drawn into whatever is on screen
  // then, and boxes that appeared meanwhile are asked about next.
  const surface = root => (root && root.isConnected ? root : document.getElementById('view') || document);
  async function hydrate(root, key) {
    if (!root || !key) return;
    const d = store(key), asked = new Set();
    for (let round = 0; round < 3; round++) {
      const on = groupsOn(surface(root), key);
      const need = [...on].filter(([sig]) => { const g = d.groups.get(sig); return !asked.has(sig) && (!g || g.pending); }).map(([, calls]) => calls);
      need.forEach(calls => asked.add(sigOf(calls)));
      if (!need.length) break;
      if (inflight.has(key)) { try { await inflight.get(key); } catch {} continue; }
      const work = (async () => {
        const res = await fetch('/api/conversation/changes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: key, groups: need }) });
        const out = await res.json();
        if (!res.ok || out.error) throw Error(out.error || 'The changes could not be read');
        need.forEach((calls, i) => {
          const g = out.groups[i]; if (!g) return;
          const sig = sigOf(calls), before = d.groups.get(sig);
          d.groups.set(sig, g);
          // A box still growing: what was read of its files may be stale.
          if (before?.pending) for (const k of [...contents.keys()]) if (k.startsWith(key + '\0' + sig + '\n')) contents.delete(k);
        });
        for (const [call, files] of Object.entries(out.steps || {})) d.steps.set(call, files);
      })();
      inflight.set(key, work);
      try { await work; } catch (err) { console.warn('changes of the steps:', err.message); break; } finally { inflight.delete(key); }
    }
    paint(surface(root), key);
    // A box whose steps are still running is asked again shortly.
    if ([...groupsOn(surface(root), key).keys()].some(sig => d.groups.get(sig)?.pending)) {
      clearTimeout(retries.get(key));
      retries.set(key, setTimeout(() => { retries.delete(key); hydrate(surface(root), key); }, 4000));
    }
  }

  function paintStrip(s, key) {
    const g = shownGroup(key, s.dataset.scCalls);
    const calls = s.dataset.scCalls.split(',');
    const html = listHtml(key, calls, g);
    const list = s.querySelector(':scope > .sc-list');
    // Unchanged rows are left alone: an open card keeps its scroll and marks.
    if (list._html !== html) {
      const had = new Map([...list.querySelectorAll(':scope .sc-card')].map(c => [c.dataset.scCard, c]));
      list.innerHTML = html; list._html = html;
      for (const shell of list.querySelectorAll('.sc-card')) {
        const old = had.get(shell.dataset.scCard);
        if (old && old.dataset.ready) shell.replaceWith(old); else fillCard(shell, key);
      }
    }
    s.hidden = !g.files.length && !(g.during || []).length;
  }

  function anchorInScroll(root) {
    if (!root) return null;
    const sc = (root.closest && root.closest('.timeline-scroll, .v2-ls-blocks'))
      || (root.querySelector && root.querySelector('.timeline-scroll'));
    if (!sc) return null;
    // Only anchor-compensate when the user is scrolled up (not pinned at bottom).
    if (sc.scrollHeight - sc.scrollTop - sc.clientHeight <= 24) return null;
    const hostTop = sc.getBoundingClientRect().top;
    const hostBot = sc.getBoundingClientRect().bottom;
    const candidates = sc.querySelectorAll('.timeline-row, [data-seg-key], .md-body, details.v2-steps, .v2-ls-unit, .ls-b');
    let anchor = null;
    for (const el of candidates) {
      const r = el.getBoundingClientRect();
      if (r.height <= 0) continue;
      if (r.top >= hostTop - 2 && r.top <= hostBot) { anchor = el; break; }
      if (r.top < hostTop && r.bottom > hostTop + 12) anchor = el;
    }
    if (!anchor) return null;
    return { sc, anchor, beforeTop: anchor.getBoundingClientRect().top };
  }
  function restoreAnchor(saved) {
    if (!saved || !saved.anchor.isConnected || !saved.sc.isConnected) return;
    const delta = saved.anchor.getBoundingClientRect().top - saved.beforeTop;
    if (Math.abs(delta) > 0.5) saved.sc.scrollTop += delta;
  }

  function paint(root, key) {
    const savedAnchor = anchorInScroll(root);
    const d = store(key);
    for (const s of root.querySelectorAll('.sc-strip')) if (s.dataset.scKey === key) paintStrip(s, key);
    for (const c of root.querySelectorAll('.sc-chips')) {
      if (c.dataset.scKey !== key) continue;
      const files = d.steps.get(c.dataset.scCall) || [];
      const html = files.map(f => chipHtml(c.dataset.scCall, f)).join('');
      if (c._html !== html) { c.innerHTML = html; c._html = html; }
    }
    for (const c of root.querySelectorAll('.sc-count')) {
      if (c.dataset.scKey !== key) continue;
      const f = (d.steps.get(c.dataset.scCount) || []).find(x => x.path === c.dataset.scPath);
      const html = f ? countHtml(f) : '';
      if (c.innerHTML !== html) c.innerHTML = html;
    }
    // "Review whole turn" only where the turn changed files.
    for (const b of root.querySelectorAll('.tg-review-turn[data-sc-turn]')) {
      let calls; try { calls = new Set(JSON.parse(b.dataset.stepReview).calls); } catch { continue; }
      let files = 0;
      for (const [sig, g] of d.groups) if (calls.has(sig.split(',')[0])) files += g.files.length;
      b.hidden = !files;
      const label = b.querySelector('.sc-turn-files');
      if (label) label.textContent = files ? `\u00a0· ${files} ${files === 1 ? 'file' : 'files'}` : '';
    }
    // Step cards open before a re-render come back after their step.
    for (const [id, st] of openOf(key)) {
      if (!st.step || root.querySelector(`.sc-card[data-sc-card="${CSS.escape(id)}"]`)) continue;
      const btn = [...root.querySelectorAll('[data-sc-calls]')].find(b => !b.closest('.sc-strip') && b.dataset.scCalls === st.calls.join(',') && b.dataset.fileDiff === st.path);
      if (btn) placeStepCard(btn, key, id);
    }
    marks.prune();
    restoreAnchor(savedAnchor);
  }

  // ---- opening and closing ----
  /** A row, chip or edit step's file name was pressed. true: handled here. */
  function claims(button) { return !!(button && button.dataset && button.dataset.scCalls); }
  function toggle(button) {
    const key = button.closest('[data-sc-key]')?.dataset.scKey || button.closest('[data-msg-key]')?.dataset.msgKey;
    if (!key) return false;
    const calls = button.dataset.scCalls.split(',').filter(Boolean), path = button.dataset.fileDiff, id = cardId(calls, path);
    const open = openOf(key);
    const inStrip = !!button.closest('.sc-strip');
    if (open.has(id)) {
      closeCard(key, id, button);
      return true;
    }
    open.set(id, { calls, path, step: !inStrip, mode: null });
    if (inStrip) {
      button.insertAdjacentHTML('afterend', cardShellHtml(key, id));
      fillCard(button.nextElementSibling, key);
    } else placeStepCard(button, key, id);
    button.setAttribute('aria-expanded', 'true');
    return true;
  }
  function placeStepCard(button, key, id) {
    const step = button.closest('.v2-tool-line, .v2-tool-row, .msg') || button;
    let at = step;
    while (at.nextElementSibling && at.nextElementSibling.matches('.sc-card.sc-step-card')) at = at.nextElementSibling;
    at.insertAdjacentHTML('afterend', cardShellHtml(key, id, true));
    fillCard(at.nextElementSibling, key);
    button.setAttribute('aria-expanded', 'true');
  }
  function closeButtonHtml() {
    return '<button type="button" data-sc-act="close" title="Close preview (Escape while inside)">close</button>';
  }
  function closeCard(key, id, origin) {
    const open = openOf(key), st = open.get(id);
    if (!st) return;
    const buttons = [...document.querySelectorAll('button[data-sc-calls][data-file-diff]')].filter(b =>
      b.dataset.scCalls === sigOf(st.calls) && b.dataset.fileDiff === st.path &&
      (b.closest('[data-sc-key]')?.dataset.scKey || b.closest('[data-msg-key]')?.dataset.msgKey) === key);
    const local = origin?.closest('.sc-item')?.querySelector(':scope > .sc-row');
    const trigger = buttons.includes(origin) ? origin : buttons.includes(local) ? local : buttons[0];
    st.tableView?.dispose();
    open.delete(id);
    for (const card of document.querySelectorAll('.sc-card')) {
      if (card.dataset.scKey === key && card.dataset.scCard === id) card.remove();
    }
    for (const button of buttons) button.setAttribute('aria-expanded', 'false');
    marks.prune();
    if (trigger) {
      trigger.focus({ preventScroll: true });
      // Only reveal the row if it is outside the reading viewport. Closing
      // a preview must not move an already visible row to the top.
      trigger.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    }
  }
  function cardShellHtml(key, id, step = false) {
    return `<div class="sc-card${step ? ' sc-step-card' : ''}" data-sc-card="${e(id)}" data-sc-key="${e(key)}" role="region" aria-label="Change to ${e(baseName(id.split('\n')[1]))}"><div class="sc-card-head"><span class="sc-what">Reading the change…</span><span class="sc-acts">${closeButtonHtml()}</span></div></div>`;
  }

  async function fillCard(card, key) {
    const id = card.dataset.scCard, st = openOf(key).get(id);
    if (!st) return;
    wireCard(card, key, st, null);
    let c = contents.get(key + '\0' + id);
    if (!c) {
      try {
        const q = new URLSearchParams({ id: key, calls: st.calls.join(','), path: st.path });
        const res = await fetch('/api/conversation/change?' + q);
        c = await res.json();
        if (!res.ok || c.error) throw Error(c.error || 'The change could not be read');
      } catch (err) {
        if (!card.isConnected) return;
        card.innerHTML = `<div class="sc-card-head"><span class="sc-what">${e(err.message)}</span><span class="sc-acts"><button type="button" data-sc-act="open">open the file</button>${closeButtonHtml()}</span></div>`;
        wireCard(card, key, st, null);
        return;
      }
      remember(key, id, c);
    }
    if (!card.isConnected) return;
    try { renderCard(card, key, st, c); }
    catch (err) {
      // Never a card stuck on "Reading…": say so, and keep the file one press away.
      console.error(err);
      card.innerHTML = `<div class="sc-card-head"><span class="sc-what">This change could not be drawn here (${e(err.message)}).</span><span class="sc-acts"><button type="button" data-sc-act="open">open the file</button>${closeButtonHtml()}</span></div>`;
      wireCard(card, key, st, c);
    }
  }

  // ---- the card ----
  function lang(path) { return typeof fileHighlightLang === 'function' ? fileHighlightLang(path) : 'txt'; }
  const isMd = p => /\.(md|markdown|mdx)$/i.test(p);
  const isTable = p => typeof TableView !== 'undefined' && TableView.isTablePath(p);
  const TABLE_MAX = 8 * 1024 * 1024; // characters drawn as a table here; past it, the file view
  function whatHtml(c, st) {
    const n = t => { const k = t ? t.split('\n').length - (t.endsWith('\n') ? 1 : 0) : 0; return `${k.toLocaleString()} ${k === 1 ? 'line' : 'lines'}`; };
    const main = c.kind === 'added' ? 'New file' + (c.next?.text != null ? ' · ' + n(c.next.text) : '')
      : c.kind === 'deleted' ? 'Deleted' + (c.old?.text != null ? ' · it had ' + n(c.old.text) : '')
      : c.kind === 'written' ? 'Written' + (c.next?.text != null ? ' · ' + n(c.next.text) : '')
      : 'Changed' + (c.add != null ? ` · +${c.add} −${c.del}` : '');
    const how = {
      observed: 'found by comparing the folder before and after',
      command: 'read from the command · the file as it is now',
      recorded: c.rebuilt ? 'rebuilt from the recorded edits and today\u2019s file' : c.hunks ? 'the edits as recorded, without the rest of the file' : 'as the tool recorded it',
    }[c.how];
    const since = c.current === 'changed' ? '<span class="sc-tag sc-warn">changed since</span>' : c.current === 'deleted' ? '<span class="sc-tag sc-warn">deleted since</span>' : c.current === 'recreated' ? '<span class="sc-tag sc-warn">back on disk since</span>' : '';
    const shared = c.shared ? '<span class="sc-tag sc-warn">another conversation edited it at the same time</span>' : '';
    const steps = c.steps > 1 ? ` over ${c.steps} steps` : '';
    return `<span class="sc-what"><b>${e(main)}</b>${e(steps)}${how ? ` <span class="sc-how">· ${e(how)}</span>` : ''}</span>${since}${shared}`;
  }
  function modesOf(c) {
    const m = [];
    const hasOld = c.old?.text != null, hasNext = c.next?.text != null;
    if (c.hunks) m.push(['changes', 'the edits']);
    else if (hasOld && hasNext) m.push(['changes', 'changes']);
    if (hasNext && isMd(c.path) && c.next.text.length <= 300000) m.push(['page', 'page']);
    if (hasNext && isTable(c.path) && c.next.text.length <= TABLE_MAX) m.push(['table', 'table']);
    if (hasNext && !hasOld && !c.hunks) m.push(['source', isMd(c.path) ? 'source' : isTable(c.path) ? 'text' : 'file']);
    if (!hasNext && hasOld) m.push(['was', 'what it was']);
    if (c.now != null && hasNext) m.push(['now', 'since then']);
    return m;
  }
  function defaultMode(c) {
    const m = modesOf(c).map(x => x[0]);
    if (c.kind === 'deleted') return 'none';
    if (m.includes('changes')) return 'changes';
    if (m.includes('page')) return 'page';
    if (m.includes('table')) return 'table';
    if (m.includes('source')) return 'source';
    return 'none';
  }
  function renderCard(card, key, st, c) {
    const modes = modesOf(c);
    const mode = st.mode && (st.mode === 'none' || modes.some(x => x[0] === st.mode)) ? st.mode : defaultMode(c);
    st.mode = mode;
    const toggles = modes.length > 1 || (modes.length === 1 && mode === 'none')
      ? modes.map(([m, label]) => `<button type="button" data-sc-mode="${m}" aria-pressed="${m === mode}">${e(label)}</button>`).join('') : '';
    card.innerHTML = `<div class="sc-card-head">${whatHtml(c, st)}<span class="sc-acts">${toggles}` +
      `<button type="button" data-sc-act="open" title="Open the file as it is now, beside the conversation (Shift: full page)">open</button>` +
      `<button type="button" data-sc-act="review" title="Review these steps: comment on lines, mark files reviewed, send notes back">review</button>${closeButtonHtml()}</span></div>` +
      `<div class="sc-body" tabindex="0" role="region" aria-label="Preview of ${e(baseName(st.path))}">${bodyHtml(key, st, c, mode)}</div>`;
    // The table draws itself (sorting, filtering, opening rows), and keeps
    // what the reader chose in st.table while the card is drawn again.
    st.tableView?.dispose();
    st.tableView = null;
    const tableHost = card.querySelector('[data-sc-table]');
    if (tableHost) st.tableView = TableView.mount(tableHost, c.next.text, { path: c.path, state: st.table || (st.table = {}), compact: true });
    card.dataset.ready = '1';
    wireCard(card, key, st, c);
    marks.apply(card);
  }
  function wireCard(card, key, st, c) {
    card.onkeydown = ev => {
      if (ev.key !== 'Escape' || ev.isComposing || ev.defaultPrevented) return;
      ev.preventDefault();
      ev.stopPropagation();
      closeCard(key, card.dataset.scCard, card);
    };
    card.onclick = ev => {
      const b = ev.target.closest('button');
      if (!b || !card.contains(b)) return;
      ev.stopPropagation();
      if (b.dataset.scMode) { st.mode = b.dataset.scMode === st.mode && c.kind === 'deleted' ? 'none' : b.dataset.scMode; renderCard(card, key, st, c); return; }
      if (b.dataset.scGap) return openGap(card, b);
      if (b.dataset.scMore) { st.more = (st.more || 1) + 1; renderCard(card, key, st, c); return; }
      if (b.dataset.scAll) { st.all = true; renderCard(card, key, st, c); return; }
      const act = b.dataset.scAct;
      if (act === 'close') { closeCard(key, card.dataset.scCard, card); return; }
      if (act === 'open' && typeof openPathInApp === 'function') openPathInApp({ key, path: st.path, button: b, page: ev.shiftKey });
      if (act === 'review') review(key, st);
    };
  }
  async function review(key, st) {
    if (typeof openStepReview !== 'function') return;
    await openStepReview({ key, calls: st.calls });
    for (let i = 0; i < 60; i++) {
      const card = [...document.querySelectorAll('.cr-file')].find(x => x.crFile && (x.crFile.livePath === st.path || st.path.endsWith('/' + x.crFile.path)));
      if (card) { card.open = true; card.scrollIntoView({ block: 'start' }); return; }
      await new Promise(r => setTimeout(r, 100));
    }
  }

  function bodyHtml(key, st, c, mode) {
    const q = side => '/api/conversation/change-blob?' + new URLSearchParams({ id: key, calls: st.calls.join(','), path: st.path, side });
    const nowPic = '/api/conversation/file-content?' + new URLSearchParams({ id: key, path: st.path });
    const nowMedia = '/api/file/media?' + new URLSearchParams({ id: key, path: st.path });
    if (c.image && (c.binary || c.next?.binary || c.next?.unavailable || c.old?.binary)) {
      const pic = (src, label) => `<figure class="sc-pic"><img src="${e(src)}" alt="${e(label + ' ' + c.name)}" loading="lazy" decoding="async"><figcaption>${e(label)}</figcaption></figure>`;
      const next = c.next?.blob ? pic(q('next'), c.old?.blob ? 'after' : 'the picture') : c.current !== 'deleted' && !c.next?.absent ? pic(nowPic, 'as it is now') : '';
      const old = c.old?.blob ? pic(q('old'), 'before') : '';
      return `<div class="sc-pics">${old}${next || '<p class="sc-note">The picture is not on disk any more, and no copy was saved.</p>'}</div>`;
    }
    if (c.audio && (c.binary || c.next?.binary || c.next?.unavailable || c.old?.binary)) {
      const clip = (src, label) => `<figure class="sc-audio"><audio controls preload="metadata" src="${e(src)}"></audio><figcaption>${e(label)}</figcaption></figure>`;
      const next = c.next?.blob ? clip(q('next'), c.old?.blob ? 'after' : 'the audio') : c.current !== 'deleted' && !c.next?.absent ? clip(nowMedia, 'as it is now') : '';
      const old = c.old?.blob ? clip(q('old'), 'before') : '';
      return `<div class="sc-pics sc-audios">${old}${next || '<p class="sc-note">The audio file is not on disk any more, and no copy was saved.</p>'}</div>`;
    }
    if (mode === 'none') return c.kind === 'deleted' ? '' : `<p class="sc-note">${e(noteOf(c))}</p>`;
    if (mode === 'page') return pageHtml(st, c.next.text);
    if (mode === 'table') return '<div class="sc-table" data-sc-table></div>';
    if (mode === 'source') return readHtml(st, c.next.text, c.path);
    if (mode === 'was') return readHtml(st, c.old.text, c.path);
    if (mode === 'now') return diffHtml(st, c.next.text, c.now, c.path, 'The file then (−) and now (+)');
    if (c.hunks) return c.hunks.map((h, i) => `<div class="sc-hunk-label">edit ${i + 1} of ${c.hunks.length}</div>` + diffHtml(st, h.old, h.next, c.path, '', true, i)).join('');
    return diffHtml(st, c.old.text, c.next.text, c.path);
  }
  function noteOf(c) {
    if (c.binary || c.next?.binary) return 'A binary file: nothing to read here. Open it to see it.';
    if (c.next?.tooLarge || c.old?.tooLarge) return 'Too large to show here. Open the file to read it.';
    const why = c.next?.unavailable || c.old?.unavailable;
    return why ? `No copy of this version: ${why}.` : 'Nothing to show.';
  }

  // Unified diff: one column at reading width, a few lines around each
  // change, the rest folded; changed words marked inside changed lines.
  function diffModel(a, b) {
    const oldLines = String(a).split('\n'), newLines = String(b).split('\n');
    const script = LineDiff.diffLines(a, b);
    const rows = [];
    let i = 0, j = 0;
    for (let k = 0; k < script.length; k++) {
      const op = script[k];
      if (op === 0) { rows.push({ t: 0, o: i + 1, n: j + 1, s: newLines[j] }); i++; j++; }
      else if (op === 1) { rows.push({ t: 1, o: i + 1, s: oldLines[i] }); i++; }
      else { rows.push({ t: 2, n: j + 1, s: newLines[j] }); j++; }
    }
    // Both ending with a newline: the empty last line is not a line.
    if (rows.length && rows[rows.length - 1].t === 0 && rows[rows.length - 1].s === '') rows.pop();
    return { rows, oldLines, newLines };
  }
  function segmentsOf(rows) {
    const keep = new Uint8Array(rows.length);
    rows.forEach((r, k) => { if (r.t) for (let x = Math.max(0, k - CONTEXT); x <= Math.min(rows.length - 1, k + CONTEXT); x++) keep[x] = 1; });
    const segs = [];
    for (let k = 0; k < rows.length;) {
      const on = keep[k]; let end = k;
      while (end < rows.length && keep[end] === on) end++;
      segs.push({ show: !!on, from: k, to: end });
      k = end;
    }
    return segs;
  }
  function highlighter(lines, path, from, to) {
    // Highlighting starts afresh at the slice: cheap, and exact except
    // inside a comment or string that began above it.
    if (typeof highlightFileLines !== 'function' || from > to) return () => null;
    const slice = lines.slice(from - 1, to).map(l => l.length > LINE_MAX ? l.slice(0, LINE_MAX) : l);
    const hl = highlightFileLines(slice.join('\n'), lang(path), { eager: true });
    return n => (n >= from && n <= to ? hl[n - from] : null);
  }
  function highlighterOf(lines, path, spans) {
    // Neighbouring stretches (a fold opened between two changes) join up.
    const merged = [];
    for (const [a, b] of spans.sort((x, y) => x[0] - y[0])) {
      const last = merged[merged.length - 1];
      if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b); else merged.push([a, b]);
    }
    const parts = merged.map(([a, b]) => highlighter(lines, path, a, b));
    return n => { for (const h of parts) { const v = h(n); if (v != null) return v; } return null; };
  }
  function lineHtml(t, n, html, text, words, sign) {
    const long = text.length > LINE_MAX;
    const body = long ? e(text.slice(0, LINE_MAX)) + '<span class="sc-cut">… ' + (text.length - LINE_MAX).toLocaleString() + ' more characters</span>' : (html ?? e(text));
    return `<div class="sc-l" data-t="${t}"${words ? ` data-w="${words}"` : ''}><span class="sc-ln">${n ?? ''}</span><span class="sc-sg">${sign}</span><code class="sc-c">${body || ' '}</code></div>`;
  }
  // Pairs of a removed and an added line: the character ranges that differ.
  function wordRanges(a, b) {
    if (a.length > 1000 || b.length > 1000) return null;
    const tok = s => s.match(/[A-Za-z0-9_]+|\s+|[^A-Za-z0-9_\s]/g) || [];
    const ta = tok(a), tb = tok(b);
    if (ta.length + tb.length > 1200) return null;
    const script = LineDiff.diffLineArrays ? LineDiff.diffLineArrays(ta, tb) : LineDiff.diffLines(ta.join('\n'), tb.join('\n'));
    const ra = [], rb = []; let i = 0, j = 0, pa = 0, pb = 0, same = 0;
    const push = (list, s, len) => { const last = list[list.length - 1]; if (last && last[1] === s) last[1] = s + len; else list.push([s, s + len]); };
    for (let k = 0; k < script.length; k++) {
      const op = script[k];
      if (op === 0) { pa += ta[i].length; pb += tb[j].length; same += ta[i].length; i++; j++; }
      else if (op === 1) { push(ra, pa, ta[i].length); pa += ta[i].length; i++; }
      else { push(rb, pb, tb[j].length); pb += tb[j].length; j++; }
    }
    // Mostly rewritten: marking words would only add noise.
    if (same < 0.35 * Math.max(a.length, b.length) || (!ra.length && !rb.length)) return null;
    return [ra, rb];
  }
  function diffHtml(st, a, b, path, caption = '', lineless = false, part = 0) {
    const m = diffModel(a, b);
    if (!m.rows.some(r => r.t)) return '<p class="sc-note">No difference in the text.</p>';
    const segs = segmentsOf(m.rows);
    const gaps = st.gaps || (st.gaps = new Set());
    // Only the stretches drawn are highlighted (a change's surroundings and
    // folds opened on request), each on its own: cheap however long the file.
    const spansO = [], spansN = [];
    segs.forEach((s, si) => {
      if (!s.show && !gaps.has(part + ':' + si)) return;
      let loO = Infinity, hiO = 0, loN = Infinity, hiN = 0;
      for (let k = s.from; k < s.to; k++) {
        const r = m.rows[k];
        if (r.o) { loO = Math.min(loO, r.o); hiO = Math.max(hiO, r.o); }
        if (r.n) { loN = Math.min(loN, r.n); hiN = Math.max(hiN, r.n); }
      }
      if (hiO) spansO.push([loO, hiO]); if (hiN) spansN.push([loN, hiN]);
    });
    const hlOld = highlighterOf(m.oldLines, path, spansO);
    const hlNew = highlighterOf(m.newLines, path, spansN);
    const budget = FIRST_ROWS * (st.more || 1);
    let drawn = 0, out = '', hidden = 0;
    for (let si = 0; si < segs.length; si++) {
      const s = segs[si], gapId = part + ':' + si;
      if (!s.show && !gaps.has(gapId)) {
        const n = s.to - s.from;
        const where = si === 0 ? 'above' : si === segs.length - 1 ? 'below' : 'unchanged';
        out += `<button type="button" class="sc-gap" data-sc-gap="${gapId}">⋯ ${n.toLocaleString()} ${where === 'unchanged' ? (n === 1 ? 'unchanged line' : 'unchanged lines') : (n === 1 ? 'line ' : 'lines ') + where}</button>`;
        continue;
      }
      for (let k = s.from; k < s.to; k++) {
        if (drawn >= budget) { hidden += s.to - k; continue; }
        const r = m.rows[k];
        let words = '';
        if (r.t === 1 || r.t === 2) {
          // The run this line belongs to, paired with the run beside it.
          const pair = pairOf(m.rows, k);
          if (pair != null) {
            const w = wordRanges(r.t === 1 ? r.s : m.rows[pair].s, r.t === 1 ? m.rows[pair].s : r.s);
            if (w) words = (r.t === 1 ? w[0] : w[1]).map(x => x.join(':')).join(',');
          }
        }
        const html = r.t === 1 ? hlOld(r.o) : hlNew(r.n);
        out += lineHtml(r.t, lineless ? '' : r.t === 1 ? r.o : r.n, html, r.s, words, r.t === 1 ? '−' : r.t === 2 ? '+' : '');
        drawn++;
      }
    }
    if (hidden) out += `<button type="button" class="sc-gap sc-more" data-sc-more="1">show ${hidden.toLocaleString()} more lines of this change</button>`;
    const widest = String(Math.max(m.oldLines.length, m.newLines.length)).length;
    return `${caption ? `<div class="sc-hunk-label">${e(caption)}</div>` : ''}<div class="sc-code${lineless ? ' sc-lineless' : ''}" style="--sc-ln:${Math.max(2, widest)}ch">${out}</div>`;
  }
  // A removed line's partner is the added line at the same place in the
  // added run that follows its removed run (and the other way round).
  function pairOf(rows, k) {
    const t = rows[k].t;
    let start = k; while (start > 0 && rows[start - 1].t === t) start--;
    let end = k; while (end < rows.length - 1 && rows[end + 1].t === t) end++;
    const at = k - start;
    if (t === 1) {
      const o = end + 1; let oe = o; while (oe < rows.length && rows[oe].t === 2) oe++;
      const len = oe - o;
      return len && Math.abs(len - (end - start + 1)) <= 2 && at < len ? o + at : null;
    }
    const o = start - 1; let os = o; while (os >= 0 && rows[os].t === 1) os--;
    const len = o - os;
    return len && Math.abs(len - (end - start + 1)) <= 2 && at < len ? os + 1 + at : null;
  }
  function openGap(card, button) {
    const key = card.dataset.scKey, st = openOf(key).get(card.dataset.scCard), c = contents.get(key + '\0' + card.dataset.scCard);
    if (!st || !c) return;
    (st.gaps || (st.gaps = new Set())).add(button.dataset.scGap);
    renderCard(card, key, st, c);
  }

  function readHtml(st, text, path) {
    const lines = String(text).split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const upto = st.all ? Math.min(lines.length, READ_MAX) : Math.min(lines.length, lines.length <= READ_FIRST + 20 ? READ_FIRST + 20 : READ_FIRST);
    const hl = highlighter(lines, path, 1, upto);
    let out = '';
    for (let n = 1; n <= upto; n++) out += lineHtml(0, n, hl(n), lines[n - 1], '', '');
    const more = lines.length - upto;
    const tail = !more ? '' : st.all
      ? `<p class="sc-note">${more.toLocaleString()} more lines: open the file to read them.</p>`
      : `<button type="button" class="sc-gap sc-more" data-sc-all="1">show all ${lines.length.toLocaleString()} lines</button>`;
    return `<div class="sc-code sc-read" style="--sc-ln:${Math.max(2, String(upto).length)}ch">${out}</div>${tail}`;
  }
  function pageHtml(st, text) {
    const html = typeof mdRender === 'function' ? mdRender(text, '') : `<pre>${e(text)}</pre>`;
    const long = text.length > 2500 || text.split('\n').length > 40;
    return `<div class="sc-page md${long && !st.all ? ' sc-capped' : ''}">${html}</div>` +
      (long && !st.all ? '<button type="button" class="sc-gap sc-more" data-sc-all="1">read the whole page</button>' : '');
  }

  // Changed words, drawn over the highlighted code without touching it
  // (CSS Custom Highlight API). Without it, lines are still marked.
  const marks = (() => {
    const ok = typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function';
    const add = ok ? new Highlight() : null, del = ok ? new Highlight() : null;
    if (ok) { CSS.highlights.set('sc-add-word', add); CSS.highlights.set('sc-del-word', del); }
    function apply(card) {
      if (!ok) return;
      for (const line of card.querySelectorAll('.sc-l[data-w]')) {
        const code = line.querySelector('.sc-c'), target = line.dataset.t === '2' ? add : del;
        const ranges = line.dataset.w.split(',').map(x => x.split(':').map(Number));
        const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
        let pos = 0, node, ri = 0;
        const nodes = [];
        while ((node = walker.nextNode())) { nodes.push([node, pos]); pos += node.data.length; }
        const locate = at => { for (let k = nodes.length - 1; k >= 0; k--) if (nodes[k][1] <= at) return [nodes[k][0], Math.min(at - nodes[k][1], nodes[k][0].data.length)]; return null; };
        for (; ri < ranges.length; ri++) {
          const [s, t] = ranges[ri];
          const a = locate(s), b = locate(t);
          if (!a || !b) continue;
          const r = new Range(); r.setStart(a[0], a[1]); r.setEnd(b[0], b[1]);
          target.add(r);
        }
      }
    }
    function prune() {
      if (!ok) return;
      for (const h of [add, del]) for (const r of [...h]) if (!r.startContainer.isConnected) h.delete(r);
    }
    return { apply, prune };
  })();

  /**
   * The list under a box of steps that is still being worked: its finished
   * steps' files, growing as each step finishes. calls: the box's finished
   * tool calls, in order. Returns the strip to place after the box.
   *
   * When the box grows, the rows already shown stay (asked about again in
   * the background) and an open row stays open, now showing the change of
   * all the finished steps. Once the box is saved, the transcript's list for
   * the same calls is this one: no jump, open rows still open.
   */
  const askingRoots = new Map();
  function queueLiveHydrate(strip, key) {
    let set = askingRoots.get(key);
    if (!set) {
      set = new Set();
      askingRoots.set(key, set);
      queueMicrotask(() => {
        askingRoots.delete(key);
        const roots = new Set();
        for (const el of set) {
          if (el && el.isConnected && el.parentElement) roots.add(el.parentElement);
        }
        for (const r of roots) hydrate(r, key);
      });
    }
    set.add(strip);
  }
  function liveStrip(strip, key, calls, known = []) {
    const sig = sigOf(calls), d = store(key);
    const knownArr = Array.isArray(known) ? known : [];
    const knownSig = knownArr.join('\0');
    if (knownArr.length) d.known.set(sig, knownArr);
    if (!strip) {
      const t = document.createElement('template');
      t.innerHTML = stripHtml(key, calls, knownArr);
      strip = t.content.firstElementChild;
      if (strip) strip._knownSig = knownSig;
    } else if (strip.dataset.scCalls !== sig) {
      const was = strip.dataset.scCalls;
      const open = openOf(key);
      const migrated = new Map();
      for (const [id, st] of [...open]) {
        if (st.step || !id.startsWith(was + '\n')) continue;
        const nextId = cardId(calls, st.path);
        open.delete(id);
        open.set(nextId, { ...st, calls });
        migrated.set(id, nextId);
      }
      // Update live card DOM ids BEFORE paintStrip so open cards are adopted in place with zero flash!
      if (migrated.size) {
        for (const card of strip.querySelectorAll('.sc-card[data-sc-card]')) {
          const nextId = migrated.get(card.dataset.scCard);
          if (nextId) card.dataset.scCard = nextId;
        }
      }
      const prev = d.groups.get(was);
      if (prev && !d.groups.has(sig)) {
        const prevPaths = new Set((prev.files || []).map(f => f.path));
        const extra = knownArr
          .filter(p => p && !prevPaths.has(p))
          .map(p => ({ path: p, name: baseName(p), dir: '', pending: true }));
        d.groups.set(sig, { ...prev, files: [...(prev.files || []), ...extra], pending: true });
      }
      strip.dataset.scCalls = sig;
      strip._knownSig = knownSig;
      paintStrip(strip, key);
    } else if (knownSig && strip._knownSig !== knownSig) {
      strip._knownSig = knownSig;
      if (!d.groups.has(sig)) paintStrip(strip, key);
    }
    const g = d.groups.get(sig);
    if (strip._asked !== sig && (!g || g.pending)) {
      strip._asked = sig;
      // After the caller has placed the strip: hydrate finds it on the page.
      queueLiveHydrate(strip, key);
    }
    return strip;
  }

  /** Collapse all open inline diff cards & expanded sub-folds for a conversation. */
  function collapse(key) {
    if (!key) return;
    cards.delete(key);
    folds.delete(key);
  }

  /** Every conversation with lists on the page (a merged answer brings its own). */
  function hydrateAll(root) {
    if (!root) return;
    const keys = new Set([...root.querySelectorAll('.sc-strip[data-sc-key], .sc-chips[data-sc-key]')].map(el => el.dataset.scKey));
    for (const key of keys) hydrate(root, key);
  }

  window.StepChanges = { stripHtml, liveStrip, chipsHtml, countSlot, hydrate, hydrateAll, claims, toggle, paint, collapse, _data: data };
})();
