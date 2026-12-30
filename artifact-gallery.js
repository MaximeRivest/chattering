/* artifact-gallery.js — Fast Visual Mini-Gallery, Project Artifacts Tab,
   Two-Tier Hybrid Search (Instant Client Fuzzy + FTS5/ColBERT), and
   Call-Ready Live Stage / Privacy-Safe Presenter Mode. */
(function () {
  'use strict';

  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const isEinkMode = () => document.documentElement.dataset.themeMode === 'binary' || (typeof isEink === 'function' && isEink());
  const isPhoneMode = () => window.matchMedia('(max-width: 700px)').matches;
  const notifyToast = (msg, fn) => { if (typeof toast === 'function') toast(msg, fn); };
  const notifyErr = msg => { if (typeof errToast === 'function') errToast(msg); else if (typeof toast === 'function') toast(msg); };

  const KIND_META = {
    web:      { icon: '◧', label: 'Web',     badge: 'WEB' },
    markdown: { icon: '¶', label: 'Docs',    badge: 'DOC' },
    image:    { icon: '▣', label: 'Images',  badge: 'IMG' },
    widget:   { icon: '◫', label: 'Widgets', badge: 'WIDGET' },
    video:    { icon: '▶', label: 'Video',   badge: 'VIDEO' },
    pdf:      { icon: '▤', label: 'PDF',     badge: 'PDF' },
    slides:   { icon: '▭', label: 'Slides',  badge: 'SLIDES' },
    svg:      { icon: '◇', label: 'SVG',     badge: 'SVG' },
    audio:    { icon: '♪', label: 'Audio',   badge: 'AUDIO' },
    folder:   { icon: '▦', label: 'Folders', badge: 'DIR' },
    text:     { icon: '≡', label: 'Text',    badge: 'TXT' },
  };
  const KIND_ORDER = ['web', 'markdown', 'image', 'widget', 'video', 'pdf', 'slides', 'svg', 'audio', 'folder', 'text'];
  const KIND_ALIASES = {
    img: 'image', picture: 'image', photo: 'image', png: 'image', jpg: 'image',
    doc: 'markdown', md: 'markdown', document: 'markdown', note: 'markdown',
    html: 'web', page: 'web', site: 'web', app: 'web',
    deck: 'slides', presentation: 'slides', inline: 'widget',
    vid: 'video', mp4: 'video', sound: 'audio', wav: 'audio', mp3: 'audio', flac: 'audio', ogg: 'audio', drawing: 'svg',
  };

  function fmtAge(ts) {
    if (!ts) return '';
    const ms = Date.now() - Date.parse(ts);
    if (!Number.isFinite(ms)) return '';
    if (typeof tinyAge === 'function') return tinyAge(ms);
    const m = Math.max(1, Math.round(ms / 60000));
    if (m < 60) return m + 'm';
    const h = Math.round(m / 60);
    if (h < 48) return h + 'h';
    const d = Math.round(h / 24);
    if (d < 60) return d + 'd';
    return new Date(ts).toLocaleDateString();
  }

  function fmtDur(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (!s) return '';
    const m = Math.floor(s / 60), r = s % 60;
    return `${m}:${String(r).padStart(2, '0')}`;
  }

  function copyText(text, label = 'Copied') {
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => notifyToast('✓ ' + label), () => fallbackCopy(text, label));
    } else fallbackCopy(text, label);
  }
  function fallbackCopy(text, label) {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); notifyToast('✓ ' + label); } catch { notifyErr('Could not copy'); }
    ta.remove();
  }

  // ---- Query parser + fast client fuzzy matching (0–5ms per keystroke) ----
  function parseSince(raw) {
    const s = String(raw || '').trim().toLowerCase();
    const m = /^(\d+)\s*(h|d|w|m|y)$/.exec(s);
    if (m) {
      const mult = { h: 3600e3, d: 86400e3, w: 7 * 86400e3, m: 30 * 86400e3, y: 365 * 86400e3 }[m[2]];
      return new Date(Date.now() - Number(m[1]) * mult).toISOString();
    }
    const t = Date.parse(s);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  }

  function parseQuery(raw) {
    const filters = { kinds: [], tags: [], areas: [], projects: [], flags: new Set(), after: null, before: null };
    const phrases = [];
    const terms = [];
    let rest = String(raw || '');
    rest = rest.replace(/(\w+):("[^"]*"|\S+)/g, (m, field, val) => {
      const f = field.toLowerCase();
      const v = val.replace(/^"|"$/g, '').trim();
      const vl = v.toLowerCase();
      if (f === 'is' || f === 'kind' || f === 'type') {
        if (['pinned', 'starred', 'published', 'shared', 'missing', 'snapshot', 'archived', 'live', 'brain', 'plan', 'scratch', 'hidden'].includes(vl)) {
          filters.flags.add(vl === 'starred' ? 'pinned' : vl === 'shared' ? 'published' : vl === 'archived' ? 'snapshot' : vl);
        } else {
          const mapped = KIND_ALIASES[vl] || vl;
          if (KIND_META[mapped]) filters.kinds.push(mapped);
        }
        return ' ';
      }
      if (f === 'area') { if (v) filters.areas.push(v); return ' '; }
      if (f === 'tag') { if (v) filters.tags.push(vl); return ' '; }
      if (f === 'in' || f === 'project' || f === 'p') { if (v) filters.projects.push(v); return ' '; }
      if (f === 'after' || f === 'since') { const d = parseSince(v); if (d) filters.after = d; return ' '; }
      if (f === 'before') { const d = parseSince(v); if (d) filters.before = d; return ' '; }
      return m;
    });
    rest = rest.replace(/"([^"]*)"/g, (_, p) => { if (p.trim()) phrases.push(p.trim().toLowerCase()); return ' '; });
    for (const t of rest.split(/\s+/)) if (t) terms.push(t.toLowerCase());
    return { terms, phrases, filters };
  }

  function fuzzySubseq(needle, hay) {
    if (!needle || needle.length < 3 || needle.length > hay.length) return 0;
    let ni = 0, gaps = 0, last = -1;
    for (let hi = 0; hi < hay.length && ni < needle.length; hi++) {
      if (hay[hi] === needle[ni]) {
        if (last >= 0 && hi > last + 1) gaps += (hi - last - 1);
        last = hi; ni++;
      }
    }
    if (ni < needle.length) return 0;
    return gaps <= needle.length * 2 ? Math.max(1, 10 - gaps) : 0;
  }

  function scoreItem(it, parsed) {
    const { terms, phrases } = parsed;
    if (!terms.length && !phrases.length) return 1;
    const title = String(it.title || '').toLowerCase();
    const subtitle = String(it.subtitle || '').toLowerCase();
    const pathStr = String(it.path || '').toLowerCase();
    const conv = String(it.conversation || '').toLowerCase();
    const area = String(it.area || '').toLowerCase();
    const folder = String(it.relFolder || '').toLowerCase();
    const tags = (it.tags || []).join(' ').toLowerCase();
    const headings = ((it.meta && it.meta.headings) || []).join(' ').toLowerCase();
    const proj = String(it.project || '').toLowerCase();
    const blob = `${title} ${tags} ${area} ${folder} ${subtitle} ${headings} ${conv} ${pathStr} ${proj}`;

    for (const p of phrases) {
      if (!blob.includes(p)) return 0;
    }
    let score = phrases.length * 40;
    for (const t of terms) {
      let s = 0;
      if (title.startsWith(t)) s = 35;
      else if (new RegExp('(?:^|[\\s·—/_.-])' + t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(title)) s = 28;
      else if (title.includes(t)) s = 22;
      else if (tags.includes(t)) s = 24;
      else if (area.includes(t) || folder.includes(t)) s = 18;
      else if (headings.includes(t)) s = 15;
      else if (conv.includes(t)) s = 13;
      else if (subtitle.includes(t)) s = 11;
      else if (pathStr.includes(t) || proj.includes(t)) s = 9;
      else {
        const fz = fuzzySubseq(t, title) || fuzzySubseq(t, `${area} ${folder} ${conv}`);
        if (fz) s = fz;
      }
      if (!s) return 0;
      score += s;
    }
    return score;
  }

  function highlightText(text, terms) {
    const raw = String(text || '');
    if (!terms || !terms.length) return esc(raw);
    const clean = terms.filter(t => t.length >= 2).map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (!clean.length) return esc(raw);
    const re = new RegExp(`(${clean.join('|')})`, 'gi');
    return raw.split(re).map((part, i) => i % 2 === 1 ? `<mark>${esc(part)}</mark>` : esc(part)).join('');
  }

  function renderServerSnippet(snip) {
    return esc(String(snip || '')).replace(/\u0001/g, '<mark>').replace(/\u0002/g, '</mark>');
  }

  // ---- Client-side manifest cache (instant <50ms reopen!) ----
  const manifestCache = new Map(); // key -> { data, at, inflight }
  const CACHE_TTL_MS = 12_000;
  const thumbRequested = new Set();

  function cacheKeyOf(project, includeUnlisted, includeHidden) {
    return `${project || '*'}|${includeUnlisted ? 1 : 0}|${includeHidden ? 1 : 0}`;
  }

  function getCached(project, includeUnlisted = false, includeHidden = false) {
    const hit = manifestCache.get(cacheKeyOf(project, includeUnlisted, includeHidden));
    return hit ? hit.data : null;
  }

  async function fetchManifest(project = '', { includeUnlisted = false, includeHidden = false, force = false } = {}) {
    const ck = cacheKeyOf(project, includeUnlisted, includeHidden);
    const hit = manifestCache.get(ck);
    if (!force && hit && hit.data && Date.now() - hit.at < CACHE_TTL_MS) return hit.data;
    if (hit && hit.inflight) return hit.inflight;
    const qs = new URLSearchParams();
    if (project) qs.set('project', project);
    if (includeUnlisted) qs.set('includeUnlisted', '1');
    if (includeHidden) qs.set('includeHidden', '1');
    const p = fetch('/api/artifacts/gallery?' + qs)
      .then(async r => {
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || 'Could not load artifacts');
        manifestCache.set(ck, { data: d, at: Date.now(), inflight: null });
        return d;
      })
      .catch(e => {
        if (hit) hit.inflight = null;
        throw e;
      });
    manifestCache.set(ck, { data: hit ? hit.data : null, at: hit ? hit.at : 0, inflight: p });
    return p;
  }

  function invalidate(project = '') {
    if (!project) { manifestCache.clear(); return; }
    for (const k of [...manifestCache.keys()]) {
      if (k.startsWith(project + '|') || k.startsWith('*|')) manifestCache.delete(k);
    }
  }

  function activeProjectContext() {
    if (typeof viewKind !== 'undefined') {
      if ((viewKind === 'project' || viewKind === 'files-browser' || viewKind === 'artifacts') && typeof projectOverviewName !== 'undefined' && projectOverviewName) {
        return projectOverviewName;
      }
      if (viewKind === 'v2' && window._v2ChatHandle && window._v2ChatHandle.store) {
        const st = window._v2ChatHandle.store;
        const p = (st.conversation && st.conversation.projectId) || st.selectedProjectId || '';
        if (p && p !== '?' && (typeof LOOSE_PROJECT === 'undefined' || p !== LOOSE_PROJECT)) return p;
      }
      if (viewKind === 'conversation' && typeof current !== 'undefined' && current && typeof projectOf === 'function') {
        const p = projectOf(current);
        if (p && p !== '?' && (typeof LOOSE_PROJECT === 'undefined' || p !== LOOSE_PROJECT)) return p;
      }
    }
    if (typeof workspaceScope === 'function') {
      const ws = workspaceScope();
      if (ws && ws !== '?' && (typeof LOOSE_PROJECT === 'undefined' || ws !== LOOSE_PROJECT)) return ws;
    }
    return '';
  }

  function projectListOptions() {
    const names = new Set();
    if (typeof sessions !== 'undefined' && Array.isArray(sessions) && typeof projectOf === 'function') {
      for (const s of sessions) {
        const p = projectOf(s);
        if (p && p !== '?' && (typeof LOOSE_PROJECT === 'undefined' || p !== LOOSE_PROJECT)) names.add(p);
      }
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  }

  // ---- Batch viewport thumbnail queue ----
  let thumbBatchPending = new Set();
  let thumbBatchTimer = 0;
  function queueViewportThumb(id) {
    if (!id || thumbRequested.has(id)) return;
    thumbRequested.add(id);
    thumbBatchPending.add(id);
    if (!thumbBatchTimer) {
      thumbBatchTimer = setTimeout(() => {
        const ids = [...thumbBatchPending].slice(0, 32);
        thumbBatchPending.clear();
        thumbBatchTimer = 0;
        if (!ids.length) return;
        fetch('/api/artifacts/thumb/request', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids }),
        }).catch(() => {});
      }, 60);
    }
  }

  function thumbUrlOf(it, sprite = false) {
    const qs = new URLSearchParams({ id: it.id });
    if (it.thumbHash) qs.set('h', it.thumbHash);
    if (sprite) qs.set('sprite', '1');
    return '/api/artifacts/thumb?' + qs;
  }

  function supportsRasterThumb(it) {
    if (!it || it.unlisted) return false;
    if (it.thumbHash) return true;
    if (it.liveness === 'missing') return false;
    if (['image', 'svg', 'pdf', 'video', 'audio'].includes(it.kind)) return it.liveness === 'live';
    if (it.kind === 'markdown') return !!(it.meta && it.meta.heroImage && it.liveness === 'live');
    if (['web', 'slides', 'widget'].includes(it.kind)) return true;
    return false;
  }

  // ---- Card HTML rendering ----
  function renderTypoCard(it) {
    const km = KIND_META[it.kind] || KIND_META.text;
    const headings = (it.meta && Array.isArray(it.meta.headings) ? it.meta.headings : []).slice(0, 3);
    const excerpt = it.subtitle || '';
    const outlineHtml = headings.length
      ? `<ul class="ag-typo-outline">${headings.map(h => `<li>${esc(h)}</li>`).join('')}</ul>`
      : excerpt
        ? `<p class="ag-typo-excerpt">${esc(excerpt)}</p>`
        : `<span class="ag-typo-glyph" aria-hidden="true">${km.icon}</span>`;
    return `<div class="ag-typo"><div class="ag-typo-h">${esc(it.title)}</div>${outlineHtml}</div>`;
  }

  function cardBadgesHtml(it) {
    const km = KIND_META[it.kind] || KIND_META.text;
    const tl = [`<span class="ag-pill ag-pill-kind-${esc(it.kind)}">${esc(km.badge)}</span>`];
    if ((it.kind === 'video' || it.kind === 'audio') && it.meta && it.meta.durationSec) tl.push(`<span class="ag-pill">${esc(fmtDur(it.meta.durationSec))}</span>`);
    else if (it.kind === 'pdf' && it.meta && it.meta.pageCount) tl.push(`<span class="ag-pill">${it.meta.pageCount}p</span>`);
    else if (it.kind === 'slides' && it.meta && it.meta.slideCount) tl.push(`<span class="ag-pill">${it.meta.slideCount} slides</span>`);
    else if (it.kind === 'markdown' && it.meta && it.meta.readMin) tl.push(`<span class="ag-pill">${it.meta.readMin}m read</span>`);
    else if (it.versionCount > 1) tl.push(`<span class="ag-pill">v${it.versionCount}</span>`);

    const tr = [];
    if (it.share) tr.push(`<span class="ag-pill ag-pill-pub" title="Published public link">● live</span>`);
    if (it.liveness === 'snapshot') tr.push(`<span class="ag-pill ag-pill-snap" title="Deleted from disk — viewable from saved checkpoint">archived</span>`);
    if (it.liveness === 'missing') tr.push(`<span class="ag-pill ag-pill-miss" title="File missing from disk">missing</span>`);
    if (it.unlisted) tr.push(`<span class="ag-pill">unlisted</span>`);

    return `<div class="ag-badges-tl">${tl.join('')}</div>` + (tr.length ? `<div class="ag-badges-tr">${tr.join('')}</div>` : '');
  }

  function cardHtml(it, { selected = false, showProject = false, showOwner = false, isMine = true, terms = [], deepSnippet = '' } = {}) {
    const hasRaster = supportsRasterThumb(it) && (it.thumbHash || ['image', 'svg', 'pdf', 'video', 'audio'].includes(it.kind) || (it.kind === 'markdown' && it.meta && it.meta.heroImage));
    const thumbInner = hasRaster
      ? `<img class="ag-thumb-img" src="${esc(thumbUrlOf(it))}" alt="" loading="lazy" decoding="async" data-thumb-id="${esc(it.id)}">` +
        (it.kind === 'video' && it.hasSprite ? `<div class="ag-scrub-layer" data-sprite="${esc(thumbUrlOf(it, true))}"></div><div class="ag-scrub-bar"><div class="ag-scrub-fill"></div></div>` : '')
      : renderTypoCard(it);

    const where = [
      showProject && it.project ? it.project : '',
      showOwner && !isMine && it.ownerName ? it.ownerName : '',
      it.area || (it.relFolder ? it.relFolder.split('/').slice(-2).join('/') : ''),
      it.conversation && it.conversation !== 'Pinned from Files' ? it.conversation : '',
    ].filter(Boolean).slice(0, 2).join(' · ');

    const linkTip = it.share && it.share.url ? 'Copy public share link (L)' : 'Publish or copy share link (L)';
    const acts = it.unlisted
      ? `<div class="ag-card-acts"><button type="button" class="ag-card-act" data-act="promote" title="Add to project Artifacts">+ Add</button><button type="button" class="ag-card-act" data-act="beside" title="Open Beside">◨</button></div>`
      : `<div class="ag-card-acts">` +
          `<button type="button" class="ag-card-act${it.pinned ? ' ag-pinned' : ''}" data-act="pin" title="${it.pinned ? 'Unpin (S)' : 'Pin for calls (S)'}" aria-label="Pin">${it.pinned ? '★' : '☆'}</button>` +
          `<button type="button" class="ag-card-act" data-act="beside" title="Open Beside (B)" aria-label="Open Beside">◨</button>` +
          `<button type="button" class="ag-card-act" data-act="link" title="${esc(linkTip)}" aria-label="Share link">🔗</button>` +
          `<button type="button" class="ag-card-act" data-act="refer" title="Refer in chat (C)" aria-label="Refer in chat">💬</button>` +
          (it.key ? `<button type="button" class="ag-card-act" data-act="conv" title="Jump to source conversation (O)" aria-label="Source conversation">↗</button>` : '') +
        `</div>`;

    const tagsHtml = it.tags && it.tags.length
      ? `<div class="ag-card-tags">${it.tags.map(t => `<span class="ag-tag-badge">#${esc(t)}</span>`).join('')}</div>`
      : '';
    const snipHtml = deepSnippet
      ? `<div class="ag-card-snip">${renderServerSnippet(deepSnippet)}</div>`
      : (it.subtitle && it.kind !== 'markdown' ? `<div class="ag-card-snip">${highlightText(it.subtitle, terms)}</div>` : '');

    return `<article class="ag-card${selected ? ' ag-sel' : ''}${it.liveness === 'missing' ? ' ag-missing' : ''}" tabindex="0" role="option" aria-selected="${selected}" data-id="${esc(it.id)}" data-kind="${esc(it.kind)}" data-need-thumb="${!it.thumbHash && supportsRasterThumb(it) ? '1' : '0'}">` +
      `<div class="ag-thumb">${thumbInner}${cardBadgesHtml(it)}${acts}</div>` +
      `<div class="ag-card-info">` +
        `<div class="ag-card-title">${highlightText(it.title, terms)}</div>` +
        `<div class="ag-card-meta"><span>${esc(where || (it.origin === 'brain' ? 'agent artifact' : it.kind))}</span><span class="ag-card-age">${esc(fmtAge(it.ts))}</span></div>` +
        snipHtml + tagsHtml +
      `</div></article>`;
  }

  // ---- Per-person filter helpers (matches Gantt #ganttWho behavior) ----
  const AG_WHO_KEY = 'chattering.ag.who';
  function agWhoSaved() { try { return localStorage.getItem(AG_WHO_KEY) || ''; } catch { return ''; } }
  function saveAgWho(val) { try { localStorage.setItem(AG_WHO_KEY, val); } catch {} }
  function canonicalPersonId(id) {
    if (!id) return '';
    return typeof peopleCanonicalId === 'function' ? peopleCanonicalId(id) : String(id);
  }
  function viewerInfoOf(data) {
    const me = typeof peopleState !== 'undefined' && peopleState && peopleState.me;
    return {
      id: (data && data.viewer && data.viewer.id) || (me && me.id) || '',
      account: (data && data.viewer && data.viewer.account) || (me && me.account) || 'owner',
    };
  }
  function activePeopleOf(data) {
    if (data && Array.isArray(data.people) && data.people.length) return data.people;
    if (typeof peopleState !== 'undefined' && peopleState && Array.isArray(peopleState.users)) {
      return peopleState.users.filter(u => u && !u.disabled);
    }
    return [];
  }
  function itemIsMine(it, data) {
    if (!it) return true;
    const v = viewerInfoOf(data);
    const meId = canonicalPersonId(v.id);
    if (meId && it.ownerId) return canonicalPersonId(it.ownerId) === meId;
    return (it.sourceAccount || 'owner') === (v.account || 'owner');
  }
  function computeFacetsForItems(items) {
    const kinds = {};
    const areaCounts = new Map();
    const clusterCounts = new Map();
    const tagCounts = new Map();
    const projCounts = new Map();
    let pinnedCount = 0, publishedCount = 0, missingCount = 0, planCount = 0;
    for (const it of items) {
      if (!it || it.unlisted) continue;
      if (it.liveness === 'missing') missingCount++;
      else {
        kinds[it.kind] = (kinds[it.kind] || 0) + 1;
        if (it.pinned) pinnedCount++;
        if (it.share) publishedCount++;
        if (it.isPlan || it.origin === 'scratch') planCount++;
        if (it.area) areaCounts.set(it.area, (areaCounts.get(it.area) || 0) + 1);
        if (it.relFolder) {
          const seg = it.relFolder.split('/').slice(0, 2).join('/');
          if (seg && seg !== it.area) clusterCounts.set(seg, (clusterCounts.get(seg) || 0) + 1);
        }
        for (const t of (it.tags || [])) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
        if (it.project) projCounts.set(it.project, (projCounts.get(it.project) || 0) + 1);
      }
    }
    const baseCount = items.filter(i => i && !i.unlisted).length;
    return {
      kinds,
      areas: [...areaCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([name, count]) => ({ name, count })),
      clusters: [...clusterCounts.entries()].filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, count]) => ({ name, count })),
      tags: [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 16).map(([name, count]) => ({ name, count })),
      projects: [...projCounts.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })),
      counts: { total: baseCount, live: baseCount - missingCount, pinned: pinnedCount, published: publishedCount, missing: missingCount, plans: planCount },
    };
  }

  // ---- Core reusable Gallery Controller (powers Modal AND Project Page) ----
  const activeControllers = new Set();
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('chattering:identity', () => {
      for (const c of activeControllers) {
        if (c.data) c.render();
        else c._renderWhoBar();
      }
    });
  }

  class GalleryController {
    constructor(hostEl, { mode = 'modal', project = '', initialQuery = '', initialKind = '', present = false, onClose = null } = {}) {
      this.hostEl = hostEl;
      this.mode = mode; // 'modal' | 'page'
      this.project = project || '';
      this.allProjects = !this.project;
      this.query = initialQuery || '';
      this.kind = initialKind || '';
      this.area = '';
      this.tag = '';
      this.who = agWhoSaved() || 'mine'; // 'mine' | <userId> | 'all'
      this.onlyPinned = false;
      this.onlyPublished = false;
      this.recentDays = 0; // 0 | 7 | 30
      this.hidePlans = false;
      this.showMissing = false;
      this.includeUnlisted = false;
      this.sort = 'recent'; // 'recent' | 'frecency' | 'alpha'
      this.group = 'none';  // 'none' | 'area' | 'conv' | 'date'
      this.density = localStorage.getItem('chattering.ag.density') || 'grid'; // 'grid' | 'list'
      this.einkPage = 0;
      this.selectedId = null;
      this.presentWindow = !!present;
      this.onClose = onClose;

      this.data = null;
      this.loading = false;
      this.deepHits = new Map(); // id -> { snippet, via, score }
      this.deepTimer = 0;
      this.deepSeq = 0;
      this.visibleItems = [];
      this.thumbObs = null;

      activeControllers.add(this);
      this._buildShell();
      this._wireEvents();
      this.load();
    }

    _otherPeople() {
      const meId = canonicalPersonId(viewerInfoOf(this.data).id);
      const list = activePeopleOf(this.data);
      const seen = new Set();
      const others = [];
      for (const u of list) {
        if (!u || u.disabled) continue;
        const cid = canonicalPersonId(u.id);
        if (meId && cid === meId) continue;
        if (seen.has(cid)) continue;
        seen.add(cid);
        others.push({ id: u.id, canonicalId: cid, name: u.name || u.id });
      }
      // Also include any distinct non-viewer owner present on visible items.
      for (const it of (this.data && this.data.items) || []) {
        if (!it || !it.ownerId || itemIsMine(it, this.data)) continue;
        const cid = canonicalPersonId(it.ownerId);
        if (!cid || seen.has(cid)) continue;
        seen.add(cid);
        others.push({ id: it.ownerId, canonicalId: cid, name: it.ownerName || it.ownerId });
      }
      return others;
    }

    _effectiveWho() {
      const others = this._otherPeople();
      if (!others.length) return 'all';
      if (this.who === 'all' || this.who === 'mine') return this.who;
      const wantCid = canonicalPersonId(this.who);
      const hit = others.find(o => o.canonicalId === wantCid);
      return hit ? hit.id : 'mine';
    }

    _matchesWho(it, who) {
      if (!who || who === 'all') return true;
      if (who === 'mine') return itemIsMine(it, this.data);
      const wantCid = canonicalPersonId(who);
      return it && it.ownerId ? canonicalPersonId(it.ownerId) === wantCid : false;
    }

    _renderWhoBar() {
      const host = this.hostEl.querySelector('[data-ag-who-bar]');
      if (!host) return;
      const others = this._otherPeople();
      if (!others.length) {
        host.hidden = true;
        host.innerHTML = '';
        return;
      }
      host.hidden = false;
      const active = this._effectiveWho();
      const activeCid = active === 'mine' || active === 'all' ? active : canonicalPersonId(active);
      // Count live items per person so we only list relevant people when a household is large.
      const countsByCid = new Map();
      for (const it of (this.data && this.data.items) || []) {
        if (!it || it.liveness === 'missing' || !it.ownerId) continue;
        const cid = canonicalPersonId(it.ownerId);
        countsByCid.set(cid, (countsByCid.get(cid) || 0) + 1);
      }
      const listedOthers = others.length <= 3
        ? others
        : others.filter(o => (countsByCid.get(o.canonicalId) || 0) > 0 || o.canonicalId === activeCid);
      const btn = (val, label, title, pressed) =>
        `<button type="button" class="ag-who-btn${pressed ? ' on' : ''}" data-ag-who="${esc(val)}" aria-pressed="${pressed}" title="${esc(title)}">${esc(label)}</button>`;
      host.innerHTML =
        btn('mine', 'Mine', 'Artifacts from your own conversations and files', active === 'mine') +
        listedOthers.map(o => btn(o.id, o.name, `Artifacts from ${o.name} shared with you`, activeCid === o.canonicalId)).join('') +
        btn('all', 'Everyone', 'Every artifact you can see', active === 'all');
    }

    _buildShell() {
      const scopeProj = this.project || activeProjectContext();
      this.hostEl.innerHTML = `<div class="ag-shell">
        <div class="ag-topbar">
          <span class="ag-brand"><span class="ag-brand-icon" aria-hidden="true">◧</span>Artifacts</span>
          <div class="ag-scope-wrap" role="group" aria-label="Project scope">
            <select class="ag-scope-select" aria-label="Project"></select>
            <button type="button" class="ag-scope-all${this.allProjects ? ' on' : ''}" data-ag-all>All</button>
          </div>
          <div class="ag-who" data-ag-who-bar role="group" aria-label="Whose artifacts" hidden></div>
          <div class="ag-search-box">
            <input type="search" class="ag-search-input" placeholder="Filter by title, area, content, or is:web area:… tag:…" aria-label="Filter artifacts" value="${esc(this.query)}" autocomplete="off" spellcheck="false">
            <button type="button" class="ag-search-clear" title="Clear search" aria-label="Clear search" ${this.query ? '' : 'hidden'}>✕</button>
          </div>
          <div class="ag-top-actions">
            <button type="button" class="ag-icon-btn${this.density === 'grid' ? ' on' : ''}" data-ag-density="grid" title="Visual grid">⊞</button>
            <button type="button" class="ag-icon-btn${this.density === 'list' ? ' on' : ''}" data-ag-density="list" title="Dense list">☰</button>
            <button type="button" class="ag-icon-btn" data-ag-popout title="Pop out clean presentation gallery window for screen sharing">↗ Pop out</button>
            ${this.mode === 'modal' ? `<button type="button" class="ag-icon-btn" data-ag-close title="Close (Esc)" aria-label="Close">✕</button>` : ''}
          </div>
        </div>
        <div class="ag-facets">
          <div class="ag-facet-row ag-facet-scroll" data-ag-kinds role="group" aria-label="Kinds"></div>
          <div class="ag-facet-row ag-facet-scroll" data-ag-filters role="group" aria-label="Filters"></div>
        </div>
        <div class="ag-body" role="listbox" aria-label="Artifacts"></div>
        <div class="ag-foot">
          <span data-ag-status>Loading artifacts…</span>
          <span><kbd>↑↓←→</kbd> select · <kbd>Enter</kbd> stage · <kbd>B</kbd> beside · <kbd>L</kbd> link · <kbd>C</kbd> refer · <kbd>S</kbd> pin · <kbd>F</kbd> present</span>
        </div>
      </div>`;
      this._populateProjectSelect(scopeProj);
      this._renderWhoBar();
    }

    _populateProjectSelect(preferredProj = '') {
      const sel = this.hostEl.querySelector('.ag-scope-select');
      if (!sel) return;
      const fromData = this.data && this.data.facets && Array.isArray(this.data.facets.projects)
        ? this.data.facets.projects.map(p => p.name)
        : [];
      const all = [...new Set([this.project, preferredProj, ...fromData, ...projectListOptions()].filter(Boolean))].sort((a, b) => a.localeCompare(b));
      sel.innerHTML = (all.length ? all.map(p => `<option value="${esc(p)}"${!this.allProjects && p === this.project ? ' selected' : ''}>${esc(p)}</option>`).join('') : '<option value="">(no projects)</option>');
      if (this.allProjects) {
        sel.insertAdjacentHTML('afterbegin', `<option value="" selected>Project…</option>`);
      }
      const allBtn = this.hostEl.querySelector('[data-ag-all]');
      if (allBtn) allBtn.classList.toggle('on', this.allProjects);
    }

    async load({ force = false } = {}) {
      const targetProj = this.allProjects ? '' : this.project;
      const cached = getCached(targetProj, this.includeUnlisted, false);
      if (cached && !this.data) {
        this.data = cached;
        this.render();
      }
      this.loading = true;
      try {
        const fresh = await fetchManifest(targetProj, { includeUnlisted: this.includeUnlisted, force });
        this.data = fresh;
        this.loading = false;
        this._populateProjectSelect();
        this.render();
      } catch (e) {
        this.loading = false;
        const body = this.hostEl.querySelector('.ag-body');
        if (body && !this.data) body.innerHTML = `<div class="ag-empty">${esc(e.message || 'Could not load artifacts.')}</div>`;
      }
    }

    _scheduleDeepSearch() {
      if (this.deepTimer) { clearTimeout(this.deepTimer); this.deepTimer = 0; }
      const parsed = parseQuery(this.query);
      const textQuery = [...parsed.phrases, ...parsed.terms].join(' ').trim();
      if (textQuery.length < 3) {
        if (this.deepHits.size) { this.deepHits.clear(); this.renderBody(); }
        return;
      }
      const seq = ++this.deepSeq;
      const targetProj = this.allProjects ? '' : this.project;
      this.deepTimer = setTimeout(async () => {
        this.deepTimer = 0;
        try {
          const qs = new URLSearchParams({ q: this.query, limit: '60' });
          if (targetProj) qs.set('project', targetProj);
          const res = await fetch('/api/artifacts/search?' + qs);
          const d = await res.json().catch(() => ({}));
          if (seq !== this.deepSeq) return;
          this.deepHits.clear();
          for (const h of d.hits || []) this.deepHits.set(h.id, h);
          this.renderBody();
        } catch {}
      }, 130);
    }

    _filtered() {
      if (!this.data) return { pinned: [], main: [], deepOnly: [], totalLive: 0, totalLiveAllPeople: 0, terms: [], who: 'all' };
      const parsed = parseQuery(this.query);
      const { filters } = parsed;
      const who = this._effectiveWho();
      const allItems = [...(this.data.items || []), ...(this.includeUnlisted ? (this.data.unlisted || []) : [])];
      const items = who === 'all' ? allItems : allItems.filter(it => this._matchesWho(it, who));
      const byId = new Map(items.map(i => [i.id, i]));
      const now = Date.now();
      const sinceIso = this.recentDays ? new Date(now - this.recentDays * 86400e3).toISOString() : filters.after;

      const passesFilters = it => {
        if (!this.showMissing && !filters.flags.has('missing') && it.liveness === 'missing') return false;
        if (filters.flags.has('missing') && it.liveness !== 'missing') return false;
        if (filters.flags.has('snapshot') && it.liveness !== 'snapshot') return false;
        if (filters.flags.has('live') && it.liveness !== 'live') return false;
        if (this.hidePlans && (it.isPlan || it.origin === 'scratch')) return false;
        if (filters.flags.has('brain') && it.origin !== 'brain') return false;
        if (filters.flags.has('plan') && !it.isPlan) return false;
        if (filters.flags.has('scratch') && it.origin !== 'scratch') return false;
        if ((this.onlyPinned || filters.flags.has('pinned')) && !it.pinned) return false;
        if ((this.onlyPublished || filters.flags.has('published')) && !it.share) return false;
        const kinds = filters.kinds.length ? filters.kinds : (this.kind ? [this.kind] : []);
        if (kinds.length && !kinds.includes(it.kind)) return false;
        const areas = filters.areas.length ? filters.areas : (this.area ? [this.area] : []);
        if (areas.length && !areas.some(a => {
          const al = a.toLowerCase();
          return (it.area && it.area.toLowerCase().includes(al)) || (it.relFolder && it.relFolder.toLowerCase().includes(al));
        })) return false;
        const tags = filters.tags.length ? filters.tags : (this.tag ? [this.tag] : []);
        if (tags.length && !tags.every(t => (it.tags || []).includes(t))) return false;
        if (filters.projects.length && !filters.projects.some(p => (it.project || '').toLowerCase() === p.toLowerCase())) return false;
        if (sinceIso && it.ts && it.ts < sinceIso) return false;
        if (filters.before && it.ts && it.ts > filters.before) return false;
        return true;
      };

      const hasQuery = parsed.terms.length > 0 || parsed.phrases.length > 0;
      const matched = [];
      const matchedIds = new Set();
      for (const it of items) {
        if (!passesFilters(it)) continue;
        const sc = scoreItem(it, parsed);
        if (sc > 0) {
          matched.push({ it, sc });
          matchedIds.add(it.id);
        }
      }

      const frecencyScore = it => {
        const ageDays = Math.max(0.2, (now - (Date.parse(it.ts || '') || 0)) / 86400e3);
        const recency = 1 / Math.log2(ageDays + 2);
        const openBoost = (it.openCount || 0) * 1.5 + (it.lastOpenedAt && (now - it.lastOpenedAt) < 7 * 86400e3 ? 3 : 0);
        return (it.pinned ? 20 : 0) + (it.share ? 2 : 0) + openBoost + recency * 5;
      };

      matched.sort((a, b) => {
        if (hasQuery && b.sc !== a.sc) return b.sc - a.sc;
        if (this.sort === 'alpha') return String(a.it.title || '').localeCompare(String(b.it.title || ''));
        if (this.sort === 'frecency') return frecencyScore(b.it) - frecencyScore(a.it);
        return String(b.it.ts || '').localeCompare(String(a.it.ts || ''));
      });

      const list = matched.map(x => x.it);
      // Separate pinned strip when not searching/filtering specifically.
      const separatePinned = !hasQuery && !this.onlyPinned && this.group === 'none' && list.some(i => i.pinned);
      const pinned = separatePinned ? list.filter(i => i.pinned) : [];
      const main = separatePinned ? list.filter(i => !i.pinned) : list;

      // Deep FTS5/ColBERT matches not already in Tier-1 direct matches.
      const deepOnly = [];
      if (hasQuery && this.deepHits.size) {
        for (const [id, hit] of this.deepHits.entries()) {
          if (matchedIds.has(id)) continue;
          const it = byId.get(id);
          if (it && passesFilters(it)) deepOnly.push({ it, hit });
        }
      }

      return {
        pinned, main, deepOnly,
        terms: [...parsed.terms, ...parsed.phrases],
        totalLive: items.filter(i => i.liveness !== 'missing').length,
        totalLiveAllPeople: allItems.filter(i => i.liveness !== 'missing').length,
        who,
      };
    }

    render() {
      this._renderWhoBar();
      this._renderFacets();
      this.renderBody();
    }

    _renderFacets() {
      const kindsHost = this.hostEl.querySelector('[data-ag-kinds]');
      const filtersHost = this.hostEl.querySelector('[data-ag-filters]');
      if (!kindsHost || !filtersHost) return;
      const who = this._effectiveWho();
      const f = who === 'all'
        ? ((this.data && this.data.facets) || { kinds: {}, areas: [], clusters: [], tags: [], counts: {} })
        : computeFacetsForItems(((this.data && this.data.items) || []).filter(it => this._matchesWho(it, who)));
      const counts = f.counts || {};

      const kindChips = [`<button type="button" class="ag-chip${!this.kind ? ' on' : ''}" data-k="">All <span class="ag-n">${counts.live || 0}</span></button>`];
      for (const k of KIND_ORDER) {
        const n = f.kinds && f.kinds[k];
        if (!n) continue;
        const km = KIND_META[k] || KIND_META.text;
        kindChips.push(`<button type="button" class="ag-chip${this.kind === k ? ' on' : ''}" data-k="${k}">${km.icon} ${km.label} <span class="ag-n">${n}</span></button>`);
      }
      kindsHost.innerHTML = kindChips.join('');

      const chips = [];
      if (counts.pinned > 0 || this.onlyPinned) {
        chips.push(`<button type="button" class="ag-chip${this.onlyPinned ? ' on' : ''}" data-flag="pinned">★ Pinned <span class="ag-n">${counts.pinned || 0}</span></button>`);
      }
      if (counts.published > 0 || this.onlyPublished) {
        chips.push(`<button type="button" class="ag-chip ag-chip-pub${this.onlyPublished ? ' on' : ''}" data-flag="published"><span class="ag-dot"></span>Published <span class="ag-n">${counts.published || 0}</span></button>`);
      }
      chips.push(`<button type="button" class="ag-chip${this.recentDays === 7 ? ' on' : ''}" data-days="7">7d</button>`);
      chips.push(`<button type="button" class="ag-chip${this.recentDays === 30 ? ' on' : ''}" data-days="30">30d</button>`);

      const areaOrClusters = [
        ...(f.areas || []).map(a => ({ name: a.name, count: a.count, label: a.name.split('/').pop() })),
        ...(f.clusters || []).slice(0, 6).map(c => ({ name: c.name, count: c.count, label: c.name })),
      ].slice(0, 8);
      if (areaOrClusters.length) {
        chips.push('<span class="ag-facet-sep"></span>');
        for (const a of areaOrClusters) {
          chips.push(`<button type="button" class="ag-chip${this.area === a.name ? ' on' : ''}" data-area="${esc(a.name)}" title="${esc(a.name)}">${esc(a.label)} <span class="ag-n">${a.count}</span></button>`);
        }
      }

      if (f.tags && f.tags.length) {
        chips.push('<span class="ag-facet-sep"></span>');
        for (const t of f.tags.slice(0, 8)) {
          chips.push(`<button type="button" class="ag-chip${this.tag === t.name ? ' on' : ''}" data-tag="${esc(t.name)}">#${esc(t.name)} <span class="ag-n">${t.count}</span></button>`);
        }
      }

      if (counts.plans > 0 || this.hidePlans) {
        chips.push('<span class="ag-facet-sep"></span>');
        chips.push(`<button type="button" class="ag-chip${this.hidePlans ? ' on' : ''}" data-flag="hidePlans" title="Hide implementation plans and /tmp scratch files">Hide plans (${counts.plans || 0})</button>`);
      }
      if (counts.missing > 0 || this.showMissing) {
        chips.push(`<button type="button" class="ag-chip${this.showMissing ? ' on' : ''}" data-flag="missing" title="Show files no longer on disk">Missing (${counts.missing || 0})</button>`);
      }
      if (!this.allProjects && this.project) {
        chips.push(`<button type="button" class="ag-chip${this.includeUnlisted ? ' on' : ''}" data-flag="unlisted" title="Also show recent visual files written by agents without calling artifact()">+ Unlisted</button>`);
      }

      chips.push(`<span class="ag-facet-right">
        <select class="ag-mini-select" data-ag-sort aria-label="Sort">
          <option value="recent"${this.sort === 'recent' ? ' selected' : ''}>Recent</option>
          <option value="frecency"${this.sort === 'frecency' ? ' selected' : ''}>Frequent</option>
          <option value="alpha"${this.sort === 'alpha' ? ' selected' : ''}>A–Z</option>
        </select>
        <select class="ag-mini-select" data-ag-group aria-label="Group by">
          <option value="none"${this.group === 'none' ? ' selected' : ''}>Flat</option>
          <option value="area"${this.group === 'area' ? ' selected' : ''}>By area</option>
          <option value="conv"${this.group === 'conv' ? ' selected' : ''}>By chat</option>
          <option value="date"${this.group === 'date' ? ' selected' : ''}>By date</option>
        </select>
      </span>`);
      filtersHost.innerHTML = chips.join('');
    }

    renderBody() {
      const body = this.hostEl.querySelector('.ag-body');
      const status = this.hostEl.querySelector('[data-ag-status]');
      if (!body) return;
      if (!this.data) {
        body.innerHTML = `<div class="ag-empty">${this.loading ? 'Loading artifacts…' : 'No artifacts yet.'}</div>`;
        return;
      }

      const { pinned, main, deepOnly, terms, totalLiveAllPeople, who } = this._filtered();
      const allOrdered = [...pinned, ...main, ...deepOnly.map(x => x.it)];
      this.visibleItems = allOrdered;
      if (!allOrdered.some(i => i.id === this.selectedId)) {
        this.selectedId = allOrdered.length ? allOrdered[0].id : null;
      }

      const wrapCls = this.density === 'list' ? 'ag-list' : 'ag-grid';
      const showProject = this.allProjects;
      const showOwner = who !== 'mine' && this._otherPeople().length > 0;
      const renderCard = (it, deepSnippet = '') => cardHtml(it, {
        selected: it.id === this.selectedId,
        showProject,
        showOwner,
        isMine: itemIsMine(it, this.data),
        terms,
        deepSnippet,
      });

      if (!allOrdered.length) {
        const hasAnyFilter = !!(this.query || this.kind || this.area || this.tag || this.onlyPinned || this.onlyPublished || this.recentDays || this.hidePlans);
        if (hasAnyFilter) {
          body.innerHTML = `<div class="ag-empty">No artifacts match these filters. <button type="button" class="ghost" data-ag-reset>Clear filters</button>${who !== 'all' && totalLiveAllPeople > 0 ? ` <button type="button" class="ghost" data-ag-who="all">Show everyone\u2019s</button>` : ''}</div>`;
        } else if (who !== 'all' && totalLiveAllPeople > 0) {
          const scopeLabel = !this.allProjects && this.project ? ` in ${esc(this.project)}` : '';
          body.innerHTML = `<div class="ag-empty">No artifacts of ${who === 'mine' ? 'yours' : 'theirs'}${scopeLabel} yet (${totalLiveAllPeople} shared here). <button type="button" class="ghost" data-ag-who="all">Show everyone\u2019s (${totalLiveAllPeople})</button></div>`;
        } else {
          body.innerHTML = `<div class="ag-empty">No artifacts in this project yet. When an agent makes a page, plot, video, slides, or document, it appears here.</div>`;
        }
        if (status) status.textContent = '0 artifacts';
        return;
      }

      // E-ink: paginate cleanly (6 cards per page, no janky scrolling).
      if (isEinkMode()) {
        const perPage = this.density === 'list' ? 10 : 6;
        const totalPages = Math.max(1, Math.ceil(allOrdered.length / perPage));
        this.einkPage = Math.max(0, Math.min(totalPages - 1, this.einkPage));
        const slice = allOrdered.slice(this.einkPage * perPage, (this.einkPage + 1) * perPage);
        body.innerHTML = `<div class="${wrapCls}">${slice.map(it => renderCard(it, (this.deepHits.get(it.id) || {}).snippet || '')).join('')}</div>` +
          (totalPages > 1 ? `<div class="ag-pager"><button type="button" data-ag-page="${this.einkPage - 1}"${this.einkPage <= 0 ? ' disabled' : ''}>‹ Previous</button><span>Page ${this.einkPage + 1} of ${totalPages}</span><button type="button" data-ag-page="${this.einkPage + 1}"${this.einkPage >= totalPages - 1 ? ' disabled' : ''}>Next ›</button></div>` : '');
        if (status) status.textContent = `${allOrdered.length} artifact${allOrdered.length === 1 ? '' : 's'} · page ${this.einkPage + 1}/${totalPages}`;
        this._observeThumbs();
        return;
      }

      const chunks = [];
      if (pinned.length) {
        chunks.push(`<div class="ag-sec-head"><span>★ Pinned for calls</span><span class="ag-sec-meta">${pinned.length}</span></div>`);
        chunks.push(`<div class="${wrapCls}">${pinned.map(it => renderCard(it, (this.deepHits.get(it.id) || {}).snippet || '')).join('')}</div>`);
      }

      if (main.length) {
        if (this.group !== 'none') {
          const groups = new Map();
          for (const it of main) {
            let gKey = 'Other';
            if (this.group === 'area') gKey = it.area || (it.relFolder ? it.relFolder.split('/').slice(0, 2).join('/') : (it.origin === 'brain' ? 'Agent artifacts' : 'Project root'));
            else if (this.group === 'conv') gKey = it.conversation || 'Other';
            else if (this.group === 'date') {
              const ms = Date.now() - (Date.parse(it.ts || '') || 0);
              gKey = ms < 86400e3 ? 'Today' : ms < 7 * 86400e3 ? 'Last 7 days' : ms < 30 * 86400e3 ? 'Last 30 days' : 'Earlier';
            }
            if (!groups.has(gKey)) groups.set(gKey, []);
            groups.get(gKey).push(it);
          }
          for (const [label, list] of groups.entries()) {
            chunks.push(`<div class="ag-sec-head"><span>${esc(label)}</span><span class="ag-sec-meta">${list.length}</span></div>`);
            chunks.push(`<div class="${wrapCls}">${list.map(it => renderCard(it, (this.deepHits.get(it.id) || {}).snippet || '')).join('')}</div>`);
          }
        } else {
          if (pinned.length) chunks.push(`<div class="ag-sec-head"><span>Recent</span><span class="ag-sec-meta">${main.length}</span></div>`);
          chunks.push(`<div class="${wrapCls}">${main.map(it => renderCard(it, (this.deepHits.get(it.id) || {}).snippet || '')).join('')}</div>`);
        }
      }

      if (deepOnly.length) {
        chunks.push(`<div class="ag-sec-head"><span>Matched in content &amp; meaning</span><span class="ag-sec-meta">${deepOnly.length}${this.data.semantic ? ' · FTS5 + semantic' : ' · FTS5'}</span></div>`);
        chunks.push(`<div class="${wrapCls}">${deepOnly.map(({ it, hit }) => renderCard(it, hit.snippet || '')).join('')}</div>`);
      }

      body.innerHTML = chunks.join('');
      if (status) {
        const scopeLabel = this.allProjects ? 'all projects' : (this.project || 'all projects');
        status.textContent = `${allOrdered.length} artifact${allOrdered.length === 1 ? '' : 's'} in ${scopeLabel}${this.data.semantic ? ' · semantic ready' : ''}`;
      }
      this._observeThumbs();
    }

    _observeThumbs() {
      if (this.thumbObs) { this.thumbObs.disconnect(); this.thumbObs = null; }
      const body = this.hostEl.querySelector('.ag-body');
      if (!body || typeof IntersectionObserver === 'undefined') return;
      this.thumbObs = new IntersectionObserver(entries => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          const card = e.target;
          this.thumbObs.unobserve(card);
          if (card.dataset.needThumb === '1' && card.dataset.id) queueViewportThumb(card.dataset.id);
        }
      }, { root: body, rootMargin: '180px' });
      for (const c of body.querySelectorAll('.ag-card[data-need-thumb="1"]')) this.thumbObs.observe(c);
    }

    onThumbReady(ev) {
      if (!ev || !ev.id) return;
      if (this.data && Array.isArray(this.data.items)) {
        const it = this.data.items.find(x => x.id === ev.id);
        if (it) {
          it.thumbHash = ev.thumbHash || it.thumbHash;
          if (ev.hasSprite) it.hasSprite = true;
        }
      }
      const card = this.hostEl.querySelector(`.ag-card[data-id="${CSS.escape(ev.id)}"]`);
      if (!card) return;
      card.dataset.needThumb = '0';
      const thumb = card.querySelector('.ag-thumb');
      if (!thumb) return;
      const url = `/api/artifacts/thumb?id=${encodeURIComponent(ev.id)}&h=${encodeURIComponent(ev.thumbHash || Date.now())}`;
      let img = thumb.querySelector('img.ag-thumb-img');
      if (img) {
        img.src = url;
      } else {
        const typo = thumb.querySelector('.ag-typo');
        if (typo) typo.remove();
        img = document.createElement('img');
        img.className = 'ag-thumb-img';
        img.alt = '';
        img.loading = 'lazy';
        img.decoding = 'async';
        img.dataset.thumbId = ev.id;
        img.src = url;
        thumb.insertBefore(img, thumb.firstChild);
      }
      if (ev.hasSprite && !thumb.querySelector('.ag-scrub-layer')) {
        const layer = document.createElement('div');
        layer.className = 'ag-scrub-layer';
        layer.dataset.sprite = `/api/artifacts/thumb?id=${encodeURIComponent(ev.id)}&h=${encodeURIComponent(ev.thumbHash || '')}&sprite=1`;
        const bar = document.createElement('div');
        bar.className = 'ag-scrub-bar';
        bar.innerHTML = '<div class="ag-scrub-fill"></div>';
        thumb.insertBefore(layer, img.nextSibling);
        thumb.insertBefore(bar, layer.nextSibling);
      }
    }

    _itemById(id) {
      return this.visibleItems.find(x => x.id === id)
        || (this.data && (this.data.items || []).find(x => x.id === id))
        || (this.data && (this.data.unlisted || []).find(x => x.id === id))
        || null;
    }

    _select(id, { scroll = true } = {}) {
      this.selectedId = id;
      for (const el of this.hostEl.querySelectorAll('.ag-card.ag-sel')) {
        el.classList.remove('ag-sel');
        el.setAttribute('aria-selected', 'false');
      }
      const next = id ? this.hostEl.querySelector(`.ag-card[data-id="${CSS.escape(id)}"]`) : null;
      if (next) {
        next.classList.add('ag-sel');
        next.setAttribute('aria-selected', 'true');
        if (scroll) next.scrollIntoView({ block: 'nearest' });
      }
    }

    _moveSelection(delta) {
      if (!this.visibleItems.length) return;
      const idx = Math.max(0, this.visibleItems.findIndex(i => i.id === this.selectedId));
      const nextIdx = Math.max(0, Math.min(this.visibleItems.length - 1, idx + delta));
      this._select(this.visibleItems[nextIdx].id);
    }

    _gridCols() {
      const grid = this.hostEl.querySelector('.ag-grid');
      if (!grid || this.density === 'list') return 1;
      const cs = getComputedStyle(grid).gridTemplateColumns;
      const n = cs ? cs.split(/\s+/).filter(Boolean).length : 1;
      return Math.max(1, n);
    }

    async _togglePin(it) {
      if (!it || it.unlisted) return;
      it.pinned = !it.pinned;
      it.pinnedAt = it.pinned ? Date.now() : 0;
      this.render();
      try {
        await fetch('/api/artifacts/meta', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: it.id, pinned: it.pinned }),
        });
        notifyToast(it.pinned ? `★ Pinned “${it.title}”` : `Unpinned “${it.title}”`);
      } catch (e) { notifyErr(e.message || 'Could not save pin'); }
    }

    _wireEvents() {
      const search = this.hostEl.querySelector('.ag-search-input');
      const clearBtn = this.hostEl.querySelector('.ag-search-clear');
      const scopeSel = this.hostEl.querySelector('.ag-scope-select');

      search.addEventListener('input', () => {
        this.query = search.value;
        this.einkPage = 0;
        clearBtn.hidden = !this.query;
        this.renderBody();
        this._scheduleDeepSearch();
      });
      clearBtn.onclick = () => {
        this.query = '';
        search.value = '';
        clearBtn.hidden = true;
        this.deepHits.clear();
        this.renderBody();
        search.focus();
      };
      scopeSel.onchange = () => {
        if (!scopeSel.value) return;
        this.project = scopeSel.value;
        this.allProjects = false;
        this.area = ''; this.tag = ''; this.kind = ''; this.einkPage = 0;
        this.deepHits.clear();
        this.data = null;
        this.load();
      };

      // Video hover scrub sprite preview
      this.hostEl.addEventListener('pointermove', e => {
        if (isEinkMode()) return;
        const thumb = e.target.closest('.ag-thumb');
        if (!thumb) return;
        const layer = thumb.querySelector('.ag-scrub-layer');
        if (!layer) return;
        const card = thumb.closest('.ag-card');
        if (!layer.style.backgroundImage) layer.style.backgroundImage = `url("${layer.dataset.sprite}")`;
        const rect = thumb.getBoundingClientRect();
        const frac = Math.max(0, Math.min(0.999, (e.clientX - rect.left) / Math.max(1, rect.width)));
        const frame = Math.floor(frac * 4);
        layer.style.backgroundPosition = `${(frame / 3) * 100}% 50%`;
        const fill = thumb.querySelector('.ag-scrub-fill');
        if (fill) fill.style.width = `${Math.round(frac * 100)}%`;
        card?.classList.add('ag-scrubbing');
      });
      this.hostEl.addEventListener('pointerout', e => {
        const card = e.target.closest('.ag-card.ag-scrubbing');
        if (card && !card.contains(e.relatedTarget)) card.classList.remove('ag-scrubbing');
      });

      this.hostEl.addEventListener('change', e => {
        if (e.target.matches('[data-ag-sort]')) { this.sort = e.target.value; this.renderBody(); }
        else if (e.target.matches('[data-ag-group]')) { this.group = e.target.value; this.renderBody(); }
      });

      this.hostEl.addEventListener('click', async e => {
        const closeBtn = e.target.closest('[data-ag-close]');
        if (closeBtn) { if (this.onClose) this.onClose(); return; }

        const allBtn = e.target.closest('[data-ag-all]');
        if (allBtn) {
          this.allProjects = !this.allProjects;
          if (!this.allProjects && !this.project) this.project = activeProjectContext() || projectListOptions()[0] || '';
          if (!this.project) this.allProjects = true;
          this.area = ''; this.tag = ''; this.einkPage = 0; this.deepHits.clear(); this.data = null;
          this.load();
          return;
        }

        const whoBtn = e.target.closest('[data-ag-who]');
        if (whoBtn) {
          this.who = whoBtn.dataset.agWho || 'mine';
          saveAgWho(this.who);
          this.einkPage = 0;
          this.render();
          return;
        }

        const dens = e.target.closest('[data-ag-density]');
        if (dens) {
          this.density = dens.dataset.agDensity;
          localStorage.setItem('chattering.ag.density', this.density);
          this.hostEl.querySelectorAll('[data-ag-density]').forEach(b => b.classList.toggle('on', b.dataset.agDensity === this.density));
          this.renderBody();
          return;
        }

        const popout = e.target.closest('[data-ag-popout]');
        if (popout) {
          const p = this.allProjects ? '' : this.project;
          const url = `${location.origin}${location.pathname}#artifacts${p ? '=' + encodeURIComponent(p) : ''}&present=1`;
          window.open(url, '_blank', 'noopener,width=1280,height=840');
          return;
        }

        const reset = e.target.closest('[data-ag-reset]');
        if (reset) {
          this.query = ''; this.kind = ''; this.area = ''; this.tag = '';
          this.onlyPinned = false; this.onlyPublished = false; this.recentDays = 0;
          this.hidePlans = false; this.showMissing = false; this.einkPage = 0;
          search.value = ''; clearBtn.hidden = true; this.deepHits.clear();
          this.render();
          return;
        }

        const pg = e.target.closest('[data-ag-page]');
        if (pg && !pg.disabled) {
          this.einkPage = Number(pg.dataset.agPage) || 0;
          this.renderBody();
          return;
        }

        const kBtn = e.target.closest('[data-k]');
        if (kBtn) { this.kind = kBtn.dataset.k; this.einkPage = 0; this.render(); return; }

        const aBtn = e.target.closest('[data-area]');
        if (aBtn) { this.area = this.area === aBtn.dataset.area ? '' : aBtn.dataset.area; this.einkPage = 0; this.render(); return; }

        const tBtn = e.target.closest('[data-tag]');
        if (tBtn) { this.tag = this.tag === tBtn.dataset.tag ? '' : tBtn.dataset.tag; this.einkPage = 0; this.render(); return; }

        const dBtn = e.target.closest('[data-days]');
        if (dBtn) { const v = Number(dBtn.dataset.days); this.recentDays = this.recentDays === v ? 0 : v; this.einkPage = 0; this.render(); return; }

        const flBtn = e.target.closest('[data-flag]');
        if (flBtn) {
          const fl = flBtn.dataset.flag;
          if (fl === 'pinned') this.onlyPinned = !this.onlyPinned;
          else if (fl === 'published') this.onlyPublished = !this.onlyPublished;
          else if (fl === 'hidePlans') this.hidePlans = !this.hidePlans;
          else if (fl === 'missing') this.showMissing = !this.showMissing;
          else if (fl === 'unlisted') { this.includeUnlisted = !this.includeUnlisted; this.load({ force: true }); return; }
          this.einkPage = 0;
          this.render();
          return;
        }

        const actBtn = e.target.closest('[data-act]');
        const card = e.target.closest('.ag-card');
        if (!card) return;
        const it = this._itemById(card.dataset.id);
        if (!it) return;
        this._select(it.id, { scroll: false });

        if (actBtn) {
          e.stopPropagation();
          const act = actBtn.dataset.act;
          if (act === 'pin') return this._togglePin(it);
          if (act === 'beside') { openArtifactBeside(it); if (this.mode === 'modal' && this.onClose) this.onClose(); return; }
          if (act === 'link') return copyOrPublishArtifact(it);
          if (act === 'refer') { referArtifactInChat(it); if (this.mode === 'modal' && this.onClose) this.onClose(); return; }
          if (act === 'conv') { jumpToArtifactConversation(it); if (this.mode === 'modal' && this.onClose) this.onClose(); return; }
          if (act === 'promote') {
            await promoteFile(it.path, it.project || this.project, it.title);
            this.load({ force: true });
            return;
          }
          return;
        }

        // Default click on card: open Live Stage Lightbox (Shift+click opens Beside directly!)
        if (e.shiftKey) {
          openArtifactBeside(it);
          if (this.mode === 'modal' && this.onClose) this.onClose();
        } else {
          openStage(it, this.visibleItems, { present: this.presentWindow, onMetaChanged: () => this.render() });
        }
      });

      this._onKey = e => {
        if (!this.hostEl.isConnected) return;
        if (stageOpenNow()) return;
        if (this.mode === 'modal' && modalBackdrop && modalBackdrop.hidden) return;
        if (this.mode === 'page' && typeof viewKind !== 'undefined' && viewKind !== 'artifacts') return;

        const inInput = document.activeElement === search;
        if (e.key === 'Escape') {
          if (inInput && this.query) {
            e.preventDefault(); e.stopPropagation();
            clearBtn.click();
            return;
          }
          if (this.mode === 'modal' && this.onClose) { e.preventDefault(); e.stopPropagation(); this.onClose(); }
          return;
        }
        if (e.key === 'ArrowDown') { e.preventDefault(); this._moveSelection(inInput ? 0 : this._gridCols()); if (inInput) search.blur(); return; }
        if (e.key === 'ArrowUp' && !inInput) { e.preventDefault(); this._moveSelection(-this._gridCols()); return; }
        if (e.key === 'ArrowRight' && !inInput) { e.preventDefault(); this._moveSelection(1); return; }
        if (e.key === 'ArrowLeft' && !inInput) { e.preventDefault(); this._moveSelection(-1); return; }
        if (e.key === 'Enter' && this.selectedId) {
          const it = this._itemById(this.selectedId);
          if (it) {
            e.preventDefault(); e.stopPropagation();
            if (e.shiftKey) { openArtifactBeside(it); if (this.mode === 'modal' && this.onClose) this.onClose(); }
            else openStage(it, this.visibleItems, { present: this.presentWindow, onMetaChanged: () => this.render() });
          }
          return;
        }
        if (inInput) return;
        if (e.key === '/') { e.preventDefault(); search.focus(); search.select(); return; }
        const it = this.selectedId ? this._itemById(this.selectedId) : null;
        if (!it) return;
        const kl = e.key.toLowerCase();
        if (e.key === ' ') { e.preventDefault(); openStage(it, this.visibleItems, { present: this.presentWindow, onMetaChanged: () => this.render() }); }
        else if (kl === 'b') { e.preventDefault(); openArtifactBeside(it); if (this.mode === 'modal' && this.onClose) this.onClose(); }
        else if (kl === 'l') { e.preventDefault(); copyOrPublishArtifact(it); }
        else if (kl === 'c') { e.preventDefault(); referArtifactInChat(it); if (this.mode === 'modal' && this.onClose) this.onClose(); }
        else if (kl === 'o' && it.key) { e.preventDefault(); jumpToArtifactConversation(it); if (this.mode === 'modal' && this.onClose) this.onClose(); }
        else if (kl === 's') { e.preventDefault(); this._togglePin(it); }
        else if (kl === 'f') { e.preventDefault(); openStage(it, this.visibleItems, { present: true, onMetaChanged: () => this.render() }); }
      };
      document.addEventListener('keydown', this._onKey, true);
    }

    focusSearch() {
      if (isPhoneMode() || isEinkMode()) return;
      const search = this.hostEl.querySelector('.ag-search-input');
      if (search) { search.focus(); search.select(); }
    }

    dispose() {
      activeControllers.delete(this);
      if (this.deepTimer) clearTimeout(this.deepTimer);
      if (this.thumbObs) this.thumbObs.disconnect();
      if (this._onKey) document.removeEventListener('keydown', this._onKey, true);
      // Cancel in-flight thumbnail <img> requests when leaving Gallery so they
      // cannot occupy HTTP/1.1 connection slots during subsequent tab switches.
      if (this.hostEl) {
        try {
          this.hostEl.querySelectorAll('img').forEach(img => {
            if (!img.complete) {
              img.removeAttribute('src');
              img.src = '';
            }
          });
        } catch {}
      }
      if (thumbBatchTimer && activeControllers.size === 0) {
        clearTimeout(thumbBatchTimer);
        thumbBatchTimer = 0;
        thumbBatchPending.clear();
      }
    }
  }

  // ---- Shared Artifact Actions (never hijack conversation unless asked!) ----
  function recordOpen(it) {
    if (!it || it.unlisted || !it.id) return;
    it.openCount = (it.openCount || 0) + 1;
    it.lastOpenedAt = Date.now();
    fetch('/api/artifacts/meta', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: it.id, recordOpen: true }),
    }).catch(() => {});
  }

  async function openArtifactBeside(it) {
    if (!it) return;
    recordOpen(it);
    if (it.widget) {
      try {
        const r = await fetch('/api/artifacts/widget?' + new URLSearchParams({ id: it.key, entry: it.eid || '', call: it.call || '' }));
        const data = await r.json().catch(() => ({}));
        if (!r.ok || data.error) throw new Error(data.error || 'Could not read widget');
        const site = 'w' + String(it.call || it.id).replace(/[^a-z0-9]/gi, '').slice(-12).toLowerCase();
        if (window.Artifacts) Artifacts.openPanel({ kind: 'html', key: it.key, title: it.title || data.title || 'Widget', html: data.html, site, source: 'widget' });
      } catch (e) { notifyErr(e.message); }
      return;
    }
    if (!it.key || it.unlisted || it.promoted) {
      if (window.Beside) Beside.open({ kind: 'document', path: it.path, project: it.project || null, title: it.title }, { origin: 'middle' });
      else if (typeof openLiveFile === 'function') openLiveFile(it.path, { project: it.project || null });
      return;
    }
    if (window.Artifacts) {
      Artifacts.openPanel({ kind: 'files', key: it.key, path: it.path, title: it.title, type: it.kind || 'auto' });
    }
  }

  async function copyOrPublishArtifact(it) {
    if (!it) return;
    if (it.share && it.share.url) {
      copyText(it.share.url, `Copied public link (${it.share.slug || 'shared'})`);
      return;
    }
    const canPub = it.liveness === 'live' && window.SharesUI && it.key
      && (it.kind === 'web' || ['svg', 'image', 'pdf', 'video', 'audio'].includes(it.kind));
    if (canPub) {
      SharesUI.openPublication({ type: 'site', key: it.key, path: it.path, version: null, title: it.title });
      return;
    }
    if (it.path) {
      try {
        const body = it.key
          ? { id: it.key, path: it.path, version: 'live', type: it.kind || 'auto', title: it.title }
          : { kind: 'file', path: it.path };
        const res = await fetch('/api/artifacts/browser-link', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const d = await res.json().catch(() => ({}));
        if (res.ok && d.url) { copyText(d.url, 'Copied 30-min browser link'); return; }
      } catch {}
      copyText(it.path, 'Copied artifact path');
    }
  }

  function referArtifactInChat(it) {
    if (!it) return;
    const ref = it.widget
      ? `About the widget "${it.title}": `
      : `About the artifact "${it.title}" (${it.path}): `;
    if (window.__chatteringV2 && window.__chatteringV2.mainComposer && typeof viewKind !== 'undefined' && viewKind === 'v2') {
      window.__chatteringV2.mainComposer.setText(ref, { append: true });
      window.__chatteringV2.mainComposer.focus();
      notifyToast('Inserted reference into composer');
      return;
    }
    const box = document.getElementById('agentText');
    if (box) {
      box.value = box.value ? box.value.replace(/\s*$/, '') + '\n\n' + ref : ref;
      box.dispatchEvent(new Event('input', { bubbles: true }));
      box.focus();
      notifyToast('Inserted reference into composer');
      return;
    }
    copyText(it.path || it.title, 'Copied artifact reference');
  }

  async function jumpToArtifactConversation(it) {
    if (!it || !it.key) return;
    recordOpen(it);
    if (window.Artifacts && Artifacts.library && typeof Artifacts.library.openItem === 'function') {
      return Artifacts.library.openItem(it);
    }
    if (typeof open === 'function') await open(it.key, 'bottom');
  }

  async function promoteFile(filePath, project = '', title = '', remove = false) {
    try {
      const res = await fetch('/api/artifacts/promote', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePath, project, title, remove }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Could not update Artifacts');
      invalidate(project);
      notifyToast(remove ? 'Removed from Artifacts' : '◧ Added to project Artifacts');
      return d;
    } catch (e) { notifyErr(e.message); return null; }
  }

  // ---- Live Stage & Presenter Lightbox ----
  let stageBackdrop = null;
  let stageState = null; // { list, index, present, seq, resolved, version, widgetCall, bridge, onMetaChanged }

  function stageOpenNow() { return !!(stageBackdrop && !stageBackdrop.hidden); }

  function ensureStage() {
    if (stageBackdrop) return stageBackdrop;
    stageBackdrop = document.createElement('div');
    stageBackdrop.className = 'ag-stage-backdrop';
    stageBackdrop.hidden = true;
    stageBackdrop.innerHTML = `<div class="ag-stage" role="dialog" aria-modal="true" aria-label="Artifact viewer">
      <div class="ag-stage-head">
        <button type="button" class="ag-stage-btn" data-st="close" title="Back to gallery (Esc)">← Gallery</button>
        <div class="ag-stage-nav">
          <button type="button" class="ag-stage-btn" data-st="prev" title="Previous artifact (←)" aria-label="Previous">‹</button>
          <span class="ag-stage-count"></span>
          <button type="button" class="ag-stage-btn" data-st="next" title="Next artifact (→)" aria-label="Next">›</button>
        </div>
        <div class="ag-stage-titles">
          <span class="ag-stage-title"></span>
          <span class="ag-stage-sub"></span>
        </div>
        <select class="ag-mini-select ag-stage-ver" hidden aria-label="Version"></select>
        <div class="ag-stage-tools">
          <button type="button" class="ag-stage-btn" data-st="pin" title="Pin for calls (S)">☆</button>
          <button type="button" class="ag-stage-btn ag-stage-hide-present" data-st="edit" title="Edit title &amp; tags">✎</button>
          <button type="button" class="ag-stage-btn ag-stage-hide-present" data-st="retake" title="Retake cover thumbnail from live render">📷</button>
          <button type="button" class="ag-stage-btn" data-st="link" title="Copy public link or publish (L)">🔗 Link</button>
          <button type="button" class="ag-stage-btn ag-stage-hide-present" data-st="beside" title="Open Beside without switching conversation (B)">◨ Beside</button>
          <button type="button" class="ag-stage-btn ag-stage-hide-present" data-st="refer" title="Refer to this in chat (C)">💬 Refer</button>
          <button type="button" class="ag-stage-btn ag-stage-hide-present" data-st="conv" title="Jump to originating conversation (O)">↗ Chat</button>
          <a class="ag-stage-btn ag-stage-newtab ag-stage-hide-present" target="_blank" rel="noopener noreferrer" title="Open in new browser tab">↗ Tab</a>
          <button type="button" class="ag-stage-btn primary" data-st="present" title="Privacy-safe Present mode for screen sharing (F)">⤢ Present</button>
        </div>
      </div>
      <div class="ag-meta-bar" hidden>
        <label>Title <input type="text" class="ag-edit-title" size="34"></label>
        <label>Tags <input type="text" class="ag-edit-tags" size="24" placeholder="call, demo, paper"></label>
        <button type="button" class="ag-stage-btn primary" data-st="save-meta">Save</button>
        <button type="button" class="ag-stage-btn" data-st="hide-item" title="Hide from default gallery">Hide</button>
      </div>
      <p class="ag-stage-banner" hidden></p>
      <div class="ag-stage-body"></div>
      <div class="ag-filmstrip" role="listbox" aria-label="Artifacts filmstrip"></div>
    </div>`;
    document.body.appendChild(stageBackdrop);

    // Touch swipe left/right inside Stage
    let touchX = 0, touchY = 0;
    stageBackdrop.addEventListener('touchstart', e => {
      if (e.touches.length !== 1) return;
      touchX = e.touches[0].clientX; touchY = e.touches[0].clientY;
    }, { passive: true });
    stageBackdrop.addEventListener('touchend', e => {
      if (!stageOpenNow() || e.changedTouches.length !== 1) return;
      const dx = e.changedTouches[0].clientX - touchX;
      const dy = e.changedTouches[0].clientY - touchY;
      if (Math.abs(dx) > 75 && Math.abs(dx) > Math.abs(dy) * 1.6) stepStage(dx < 0 ? 1 : -1);
    }, { passive: true });

    stageBackdrop.addEventListener('click', async e => {
      if (e.target === stageBackdrop) { closeStage(); return; }
      const film = e.target.closest('.ag-film-item');
      if (film && stageState) {
        const idx = Number(film.dataset.idx);
        if (Number.isFinite(idx) && stageState.list[idx]) { stageState.index = idx; renderStage(); }
        return;
      }
      const btn = e.target.closest('[data-st]');
      if (!btn || !stageState) return;
      const it = stageState.list[stageState.index];
      const act = btn.dataset.st;
      if (act === 'close') closeStage();
      else if (act === 'prev') stepStage(-1);
      else if (act === 'next') stepStage(1);
      else if (act === 'present') setPresentMode(!stageState.present);
      else if (act === 'link') copyOrPublishArtifact(it);
      else if (act === 'beside') { closeStage(); closeModal(); openArtifactBeside(it); }
      else if (act === 'refer') { closeStage(); closeModal(); referArtifactInChat(it); }
      else if (act === 'conv' && it.key) { closeStage(); closeModal(); jumpToArtifactConversation(it); }
      else if (act === 'pin' && it && !it.unlisted) {
        it.pinned = !it.pinned;
        await fetch('/api/artifacts/meta', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: it.id, pinned: it.pinned }) }).catch(() => {});
        btn.textContent = it.pinned ? '★' : '☆';
        btn.classList.toggle('on', it.pinned);
        if (stageState.onMetaChanged) stageState.onMetaChanged();
      } else if (act === 'edit' && it && !it.unlisted) {
        const bar = stageBackdrop.querySelector('.ag-meta-bar');
        bar.hidden = !bar.hidden;
        if (!bar.hidden) {
          bar.querySelector('.ag-edit-title').value = it.title || '';
          bar.querySelector('.ag-edit-tags').value = (it.tags || []).join(', ');
          bar.querySelector('.ag-edit-title').focus();
        }
      } else if (act === 'save-meta' && it && !it.unlisted) {
        const bar = stageBackdrop.querySelector('.ag-meta-bar');
        const customTitle = bar.querySelector('.ag-edit-title').value.trim();
        const tags = bar.querySelector('.ag-edit-tags').value.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
        await fetch('/api/artifacts/meta', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: it.id, customTitle, tags }),
        }).catch(() => {});
        if (customTitle) it.title = customTitle;
        it.tags = tags;
        bar.hidden = true;
        stageBackdrop.querySelector('.ag-stage-title').textContent = it.title;
        if (stageState.onMetaChanged) stageState.onMetaChanged();
        notifyToast('✓ Saved artifact details');
      } else if (act === 'hide-item' && it && !it.unlisted) {
        await fetch('/api/artifacts/meta', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: it.id, hidden: true }),
        }).catch(() => {});
        it.hidden = true;
        invalidate(it.project);
        notifyToast('Hidden from gallery');
        closeStage();
        for (const c of activeControllers) c.load({ force: true });
      } else if (act === 'retake' && it && !it.unlisted) {
        btn.disabled = true;
        notifyToast('Capturing fresh cover thumbnail…');
        try {
          const r = await fetch('/api/artifacts/thumb/custom', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: it.id, retake: true, version: stageState.version || 'live' }),
          });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(d.error || 'Could not capture thumbnail');
          notifyToast('✓ Updated cover thumbnail');
        } catch (err) { notifyErr(err.message); }
        finally { btn.disabled = false; }
      }
    });

    stageBackdrop.querySelector('.ag-stage-ver').onchange = e => {
      if (!stageState) return;
      const it = stageState.list[stageState.index];
      if (it && it.widget) {
        stageState.widgetCall = e.target.value;
      } else {
        stageState.version = e.target.value || 'live';
      }
      renderStageContent();
    };

    document.addEventListener('keydown', e => {
      if (!stageOpenNow() || !stageState) return;
      const inField = e.target && e.target.closest && e.target.closest('input, textarea, select');
      if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation();
        if (stageState.present) { setPresentMode(false); return; }
        const bar = stageBackdrop.querySelector('.ag-meta-bar');
        if (bar && !bar.hidden) { bar.hidden = true; return; }
        closeStage();
        return;
      }
      if (inField) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); stepStage(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); stepStage(1); }
      else if (e.key.toLowerCase() === 'f') { e.preventDefault(); e.stopPropagation(); setPresentMode(!stageState.present); }
      else if (e.key.toLowerCase() === 'b') { e.preventDefault(); e.stopPropagation(); const it = stageState.list[stageState.index]; closeStage(); closeModal(); openArtifactBeside(it); }
      else if (e.key.toLowerCase() === 'l') { e.preventDefault(); e.stopPropagation(); copyOrPublishArtifact(stageState.list[stageState.index]); }
      else if (e.key.toLowerCase() === 'c') { e.preventDefault(); e.stopPropagation(); const it = stageState.list[stageState.index]; closeStage(); closeModal(); referArtifactInChat(it); }
      else if (e.key.toLowerCase() === 'o') { const it = stageState.list[stageState.index]; if (it && it.key) { e.preventDefault(); e.stopPropagation(); closeStage(); closeModal(); jumpToArtifactConversation(it); } }
    }, true);

    return stageBackdrop;
  }

  function setPresentMode(on) {
    if (!stageState) return;
    stageState.present = !!on;
    document.body.classList.toggle('ag-present', stageState.present);
    const btn = stageBackdrop && stageBackdrop.querySelector('[data-st="present"]');
    if (btn) {
      btn.textContent = stageState.present ? '✕ Exit present' : '⤢ Present';
      btn.classList.toggle('on', stageState.present);
    }
  }

  function stepStage(delta) {
    if (!stageState || !stageState.list.length) return;
    const next = stageState.index + delta;
    if (next < 0 || next >= stageState.list.length) return;
    stageState.index = next;
    renderStage();
  }

  function openStage(item, list = null, { present = false, onMetaChanged = null } = {}) {
    if (!item) return;
    ensureStage();
    const items = Array.isArray(list) && list.length ? list : [item];
    const index = Math.max(0, items.findIndex(x => x.id === item.id));
    stageState = { list: items, index, present: !!present, seq: 0, resolved: null, version: null, widgetCall: null, onMetaChanged };
    stageBackdrop.hidden = false;
    setPresentMode(present);
    renderStage();
  }

  function closeStage() {
    if (!stageBackdrop) return;
    if (stageState && stageState.audioDispose) { try { stageState.audioDispose(); } catch {} stageState.audioDispose = null; }
    stageBackdrop.hidden = true;
    document.body.classList.remove('ag-present');
    const body = stageBackdrop.querySelector('.ag-stage-body');
    if (body) body.replaceChildren();
    stageState = null;
  }

  function renderStage() {
    if (!stageState || !stageBackdrop) return;
    const it = stageState.list[stageState.index];
    if (!it) return;
    recordOpen(it);
    stageState.version = null;
    stageState.widgetCall = it.call || null;

    stageBackdrop.querySelector('.ag-stage-title').textContent = it.title || 'Artifact';
    stageBackdrop.querySelector('.ag-stage-sub').textContent = [
      it.project, it.area, it.path ? it.path.replace(/^\/home\/[^/]+/, '~') : (it.widget ? 'inline widget' : ''),
    ].filter(Boolean).join(' · ');
    stageBackdrop.querySelector('.ag-stage-count').textContent = stageState.list.length > 1 ? `${stageState.index + 1} / ${stageState.list.length}` : '';
    stageBackdrop.querySelector('[data-st="prev"]').disabled = stageState.index <= 0;
    stageBackdrop.querySelector('[data-st="next"]').disabled = stageState.index >= stageState.list.length - 1;

    const pinBtn = stageBackdrop.querySelector('[data-st="pin"]');
    pinBtn.hidden = !!it.unlisted;
    pinBtn.textContent = it.pinned ? '★' : '☆';
    pinBtn.classList.toggle('on', !!it.pinned);

    const linkBtn = stageBackdrop.querySelector('[data-st="link"]');
    linkBtn.textContent = it.share && it.share.url ? '🔗 Copy link' : '🔗 Share';
    linkBtn.classList.toggle('on', !!(it.share && it.share.url));

    stageBackdrop.querySelector('[data-st="conv"]').hidden = !it.key;
    stageBackdrop.querySelector('[data-st="edit"]').hidden = !!it.unlisted;
    stageBackdrop.querySelector('[data-st="retake"]').hidden = !!it.unlisted || it.liveness === 'missing' || !supportsRasterThumb(it);
    stageBackdrop.querySelector('.ag-meta-bar').hidden = true;

    // Render bottom filmstrip when there are multiple items
    const strip = stageBackdrop.querySelector('.ag-filmstrip');
    if (stageState.list.length > 1) {
      strip.hidden = false;
      const winStart = Math.max(0, stageState.index - 18);
      const winEnd = Math.min(stageState.list.length, winStart + 36);
      strip.innerHTML = stageState.list.slice(winStart, winEnd).map((x, i) => {
        const realIdx = winStart + i;
        const km = KIND_META[x.kind] || KIND_META.text;
        const hasImg = x.thumbHash || ['image', 'svg', 'pdf', 'video', 'audio'].includes(x.kind);
        return `<button type="button" class="ag-film-item${realIdx === stageState.index ? ' on' : ''}" data-idx="${realIdx}" title="${esc(x.title)}">` +
          `<div class="ag-film-thumb">${hasImg ? `<img src="${esc(thumbUrlOf(x))}" alt="" loading="lazy">` : km.icon}</div>` +
          `<div class="ag-film-title">${esc(x.title)}</div></button>`;
      }).join('');
      const activeFilm = strip.querySelector('.ag-film-item.on');
      if (activeFilm) activeFilm.scrollIntoView({ inline: 'center', block: 'nearest' });
    } else {
      strip.hidden = true;
    }

    renderStageContent();
  }

  async function renderStageContent() {
    if (!stageState || !stageBackdrop) return;
    const seq = ++stageState.seq;
    const it = stageState.list[stageState.index];
    const body = stageBackdrop.querySelector('.ag-stage-body');
    const banner = stageBackdrop.querySelector('.ag-stage-banner');
    const verSel = stageBackdrop.querySelector('.ag-stage-ver');
    const newTab = stageBackdrop.querySelector('.ag-stage-newtab');
    if (stageState.audioDispose) { try { stageState.audioDispose(); } catch {} stageState.audioDispose = null; }
    banner.hidden = true;
    verSel.hidden = true;
    newTab.hidden = true;
    body.innerHTML = `<p class="art-note">Loading…</p>`;

    // 1. Inline widget (with version switcher across revisions!)
    if (it.widget) {
      const vers = Array.isArray(it.versions) && it.versions.length ? it.versions : [{ call: it.call, eid: it.eid, ts: it.ts }];
      const chosen = vers.find(v => v.call === stageState.widgetCall) || vers[0];
      if (vers.length > 1) {
        verSel.hidden = false;
        verSel.innerHTML = vers.map((v, i) => `<option value="${esc(v.call)}"${v.call === chosen.call ? ' selected' : ''}>v${vers.length - i}${i === 0 ? ' · latest' : ''}</option>`).join('');
      }
      try {
        if (window.Artifacts && typeof Artifacts.loadConfig === 'function') await Artifacts.loadConfig().catch(() => {});
        const r = await fetch('/api/artifacts/widget?' + new URLSearchParams({ id: it.key, entry: chosen.eid || '', call: chosen.call || '' }));
        const data = await r.json().catch(() => ({}));
        if (seq !== stageState.seq) return;
        if (!r.ok || data.error) throw new Error(data.error || 'Widget could not be read.');
        const origin = window.Artifacts && Artifacts.previewOrigin ? Artifacts.previewOrigin('w' + String(chosen.call || it.id).replace(/[^a-z0-9]/gi, '').slice(-12).toLowerCase()) : '';
        const frame = document.createElement('iframe');
        frame.className = 'art-frame';
        frame.title = it.title || 'widget';
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-downloads');
        frame.referrerPolicy = 'no-referrer';
        const onMsg = ev => {
          if (ev.source !== frame.contentWindow || (origin && ev.origin !== origin)) return;
          const m = ev.data;
          if (!m || m.jsonrpc !== '2.0') return;
          if (m.method === 'ui/notifications/sandbox-proxy-ready') {
            frame.contentWindow.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/sandbox-resource-ready', params: { html: data.html } }, origin || '*');
          } else if (m.method === 'ui/initialize' && m.id != null) {
            const ctx = window.Artifacts && Artifacts.hostContext ? Artifacts.hostContext({ displayMode: 'fullscreen' }) : {};
            frame.contentWindow.postMessage({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2026-01-26', hostInfo: { name: 'chattering', version: '1' }, hostCapabilities: { openLinks: {} }, hostContext: ctx } }, origin || '*');
          }
        };
        window.addEventListener('message', onMsg);
        const proxyUrl = `${origin}/_c/proxy.html?host=${encodeURIComponent(location.origin)}`;
        if (window.__anywherePreview && typeof window.__anywherePreview.ready === 'function') {
          window.__anywherePreview.ready().then(() => { frame.src = proxyUrl; }, () => {});
        } else {
          frame.src = proxyUrl;
        }
        body.replaceChildren(frame);
        const obs = new MutationObserver(() => { if (!frame.isConnected) { window.removeEventListener('message', onMsg); obs.disconnect(); } });
        obs.observe(body, { childList: true });
      } catch (e) {
        if (seq === stageState.seq) body.innerHTML = `<p class="art-note">${esc(e.message)}</p>`;
      }
      return;
    }

    // 2. Promoted / unlisted standalone file (no originating conversation key)
    if (!it.key || it.unlisted) {
      const mediaUrl = '/api/file/media?' + new URLSearchParams({ path: it.path });
      newTab.hidden = false; newTab.href = mediaUrl;
      if (it.kind === 'image' || it.kind === 'svg') {
        body.innerHTML = `<div class="art-media"><img alt="${esc(it.title)}" src="${esc(mediaUrl)}"></div>`;
      } else if (it.kind === 'video') {
        body.innerHTML = `<div class="art-media"><video controls preload="metadata" src="${esc(mediaUrl)}"></video></div>`;
      } else if (it.kind === 'audio') {
        body.innerHTML = '<div class="art-media"></div>';
        const box = body.firstElementChild;
        if (typeof mountAudioPlayer === 'function') {
          const player = mountAudioPlayer(box, { url: mediaUrl, name: it.title || it.path?.split(/[\\/]/).pop() || 'Audio', place: it.path ? { path: it.path } : null });
          stageState.audioDispose = player.dispose;
        } else {
          box.innerHTML = `<audio controls preload="metadata" src="${esc(mediaUrl)}"></audio>`;
        }
      } else if (it.kind === 'pdf') {
        const frame = document.createElement('iframe');
        frame.className = 'art-frame';
        frame.title = it.title;
        frame.src = '/vendor/pdfjs/6.3.289/web/viewer.html?' + new URLSearchParams({ file: mediaUrl, eink: isEinkMode() ? '1' : '0' });
        body.replaceChildren(frame);
      } else if (it.kind === 'web') {
        try {
          const res = await fetch('/api/artifacts/browser-link', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'file', path: it.path }) });
          const d = await res.json().catch(() => ({}));
          if (seq !== stageState.seq) return;
          if (res.ok && d.url) {
            newTab.href = d.url;
            const frame = document.createElement('iframe');
            frame.className = 'art-frame'; frame.title = it.title;
            frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-downloads');
            frame.src = d.url;
            body.replaceChildren(frame);
            return;
          }
        } catch {}
        body.innerHTML = `<p class="art-note">Could not preview this HTML file directly. Use Beside to inspect it.</p>`;
      } else {
        try {
          const d = await (await fetch('/api/file/read?' + new URLSearchParams({ path: it.path }))).json();
          if (seq !== stageState.seq) return;
          if (d.error) throw new Error(d.error);
          const div = document.createElement('div');
          div.className = 'art-read';
          if (it.kind === 'markdown' && typeof mdRender === 'function') div.innerHTML = `<div class="md">${mdRender(d.text, '')}</div>`;
          else div.innerHTML = `<pre>${esc(d.text)}</pre>`;
          body.replaceChildren(div);
        } catch (e) {
          if (seq === stageState.seq) body.innerHTML = `<p class="art-note">${esc(e.message)}</p>`;
        }
      }
      return;
    }

    // 3. Full conversation-backed artifact (supports live disk + checkpoint version history!)
    try {
      if (window.Artifacts && typeof Artifacts.loadConfig === 'function') await Artifacts.loadConfig().catch(() => {});
      const q = new URLSearchParams({ id: it.key, path: it.path, type: it.kind || 'auto', title: it.title || '' });
      const res = await fetch('/api/artifacts/resolve?' + q);
      const r = await res.json();
      if (seq !== stageState.seq) return;
      if (!res.ok || r.error) throw new Error(r.error || 'Artifact could not be resolved.');
      stageState.resolved = r;

      const versions = [...(r.versions || []).map((v, i) => ({ id: v.id, label: `v${i + 1} · ${fmtAge(v.at ? new Date(v.at).toISOString() : '')}` }))];
      if (r.live && r.live.exists && !(versions.length && r.live.same)) versions.push({ id: 'live', label: 'Current on disk' });
      const shown = stageState.version || r.show || (versions.length ? versions[versions.length - 1].id : 'live');
      stageState.version = shown;
      if (versions.length > 1) {
        verSel.hidden = false;
        verSel.innerHTML = versions.map(v => `<option value="${esc(v.id)}"${v.id === shown ? ' selected' : ''}>${esc(v.label)}</option>`).join('');
      }

      if (!r.exists && shown === 'live') {
        banner.hidden = false;
        banner.textContent = 'These files are no longer on disk.';
      } else if (!r.exists && shown !== 'live') {
        banner.hidden = false;
        banner.textContent = 'Viewing a saved checkpoint snapshot (the files were later removed from disk).';
      }

      const origin = window.Artifacts && Artifacts.previewOrigin ? Artifacts.previewOrigin(r.site) : '';
      const fileUrl = `${origin}/a/${r.cap}/${shown}/${r.entry ? encodeURIComponent(r.entry) : ''}`;
      const blob = '/api/artifacts/blob?' + new URLSearchParams({ id: it.key, path: it.path, version: shown, head: r.head || '' });
      newTab.hidden = false; newTab.href = fileUrl;

      if (['web', 'svg', 'slides', 'folder'].includes(r.kind)) {
        const frame = document.createElement('iframe');
        frame.className = 'art-frame';
        frame.title = it.title || 'artifact';
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals allow-pointer-lock');
        frame.setAttribute('allow', 'fullscreen; clipboard-write; autoplay');
        frame.referrerPolicy = 'no-referrer';
        if (window.__anywherePreview && typeof window.__anywherePreview.ready === 'function') {
          window.__anywherePreview.ready().then(() => { frame.src = fileUrl; }, () => {});
        } else {
          frame.src = fileUrl;
        }
        body.replaceChildren(frame);
      } else if (r.kind === 'pdf') {
        const frame = document.createElement('iframe');
        frame.className = 'art-frame';
        frame.title = 'PDF: ' + (it.title || '');
        frame.src = '/vendor/pdfjs/6.3.289/web/viewer.html?' + new URLSearchParams({ file: blob, eink: isEinkMode() ? '1' : '0' });
        body.replaceChildren(frame);
      } else if (r.kind === 'image') {
        body.innerHTML = `<div class="art-media"><img alt="${esc(it.title)}" src="${esc(blob)}"></div>`;
      } else if (r.kind === 'video') {
        body.innerHTML = `<div class="art-media"><video controls preload="metadata" src="${esc(blob)}"></video></div>`;
      } else if (r.kind === 'audio') {
        body.innerHTML = '<div class="art-media"></div>';
        const box = body.firstElementChild;
        if (typeof mountAudioPlayer === 'function') {
          const player = mountAudioPlayer(box, { url: blob, name: it.title || r.relPath || 'Audio', place: it.path ? { path: it.path } : null });
          stageState.audioDispose = player.dispose;
        } else {
          box.innerHTML = `<audio controls preload="metadata" src="${esc(blob)}"></audio>`;
        }
      } else {
        const br = await fetch(blob);
        const text = br.ok ? await br.text() : 'Could not read this file.';
        if (seq !== stageState.seq) return;
        const div = document.createElement('div');
        div.className = 'art-read';
        if (r.kind === 'markdown' && typeof mdRender === 'function') div.innerHTML = `<div class="md">${mdRender(text, '')}</div>`;
        else div.innerHTML = `<pre>${esc(text)}</pre>`;
        body.replaceChildren(div);
      }
    } catch (e) {
      if (seq === stageState.seq) body.innerHTML = `<p class="art-note">${esc(e.message)}</p>`;
    }
  }

  // ---- Mini-Gallery Modal Overlay (Shift+A / Alt+A) ----
  let modalBackdrop = null;
  let modalController = null;
  let returnFocusEl = null;

  function openModal({ project = undefined, query = '', kind = '', present = false } = {}) {
    if (!modalBackdrop) {
      modalBackdrop = document.createElement('div');
      modalBackdrop.className = 'ag-backdrop';
      modalBackdrop.hidden = true;
      modalBackdrop.innerHTML = '<div class="ag-modal" role="dialog" aria-modal="true" aria-label="Artifacts gallery"></div>';
      document.body.appendChild(modalBackdrop);
      modalBackdrop.addEventListener('click', e => { if (e.target === modalBackdrop) closeModal(); });
    }
    returnFocusEl = document.activeElement;
    if (modalController) { modalController.dispose(); modalController = null; }
    const proj = project !== undefined ? project : activeProjectContext();
    modalBackdrop.hidden = false;
    const box = modalBackdrop.querySelector('.ag-modal');
    modalController = new GalleryController(box, {
      mode: 'modal',
      project: proj,
      initialQuery: query,
      initialKind: kind,
      present,
      onClose: closeModal,
    });
    modalController.focusSearch();
  }

  function closeModal() {
    if (stageOpenNow()) closeStage();
    if (modalController) { modalController.dispose(); modalController = null; }
    if (modalBackdrop) modalBackdrop.hidden = true;
    if (returnFocusEl && typeof returnFocusEl.focus === 'function' && returnFocusEl.isConnected) {
      try { returnFocusEl.focus({ preventScroll: true }); } catch {}
    }
    returnFocusEl = null;
  }

  function isOpen() {
    return stageOpenNow() || !!(modalBackdrop && !modalBackdrop.hidden);
  }

  // ---- Full-Page Gallery Mount (#project=<name>&artifacts | #artifacts[=<name>]) ----
  let pageController = null;
  function mountPage(hostEl, { project = '', present = false, switchHtml = '' } = {}) {
    if (pageController) { pageController.dispose(); pageController = null; }
    if (present) {
      document.body.classList.add('side-fold');
    }
    const title = project ? `${project} · Artifacts` : 'All Artifacts';
    hostEl.innerHTML = `<div class="ag-page">
      <div class="ag-page-head">
        ${switchHtml}
        <h1>${esc(title)}</h1>
      </div>
      <div class="ag-shell-host" style="flex:1;min-height:0;display:flex;flex-direction:column"></div>
    </div>`;
    const slot = hostEl.querySelector('.ag-shell-host');
    pageController = new GalleryController(slot, { mode: 'page', project, present });
    if (typeof wireProjectSwitch === 'function' && project) wireProjectSwitch(project, hostEl);
    return pageController;
  }

  function unmountPage() {
    if (pageController) { pageController.dispose(); pageController = null; }
  }

  // ---- Project Overview visual thumbnail strip (#pArtifacts) ----
  async function renderOverviewStrip(hostEl, project) {
    if (!hostEl || !project) return 0;
    try {
      const data = await fetchManifest(project);
      if (!hostEl.isConnected) return 0;
      const live = (data.items || []).filter(i => i.liveness !== 'missing');
      if (!live.length) { hostEl.hidden = true; return 0; }
      hostEl.hidden = false;
      const pinned = live.filter(i => i.pinned);
      const rest = live.filter(i => !i.pinned);
      const shown = [...pinned, ...rest].slice(0, 6);
      hostEl.innerHTML = `<div class="ag-overview-head">
          <h3>artifacts <span class="dim">${live.length} in ${esc(project)}</span></h3>
          <button type="button" class="ghost" data-ov-all>Open gallery (${live.length}) →</button>
        </div>
        <div class="ag-overview-strip">${shown.map(it => cardHtml(it, { showProject: false })).join('')}</div>`;
      const needIds = shown.filter(i => !i.thumbHash && supportsRasterThumb(i)).map(i => i.id);
      for (const id of needIds) queueViewportThumb(id);

      hostEl.onclick = e => {
        if (e.target.closest('[data-ov-all]')) {
          if (typeof showProjectArtifacts === 'function') showProjectArtifacts(project);
          else openModal({ project });
          return;
        }
        const actBtn = e.target.closest('[data-act]');
        const card = e.target.closest('.ag-card');
        if (!card) return;
        const it = live.find(x => x.id === card.dataset.id);
        if (!it) return;
        if (actBtn) {
          e.stopPropagation();
          const act = actBtn.dataset.act;
          if (act === 'pin') {
            it.pinned = !it.pinned;
            fetch('/api/artifacts/meta', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: it.id, pinned: it.pinned }) }).then(() => renderOverviewStrip(hostEl, project));
          } else if (act === 'beside') openArtifactBeside(it);
          else if (act === 'link') copyOrPublishArtifact(it);
          else if (act === 'refer') referArtifactInChat(it);
          else if (act === 'conv') jumpToArtifactConversation(it);
          return;
        }
        if (e.shiftKey) openArtifactBeside(it);
        else openStage(it, live, { onMetaChanged: () => renderOverviewStrip(hostEl, project) });
      };
      return live.length;
    } catch { return 0; }
  }

  // ---- SSE handlers ----
  function onThumbEvent(ev) {
    if (!ev || !ev.id) return;
    for (const c of activeControllers) c.onThumbReady(ev);
    // Also update any overview strip image if visible
    const ovCard = document.querySelector(`#pArtifacts .ag-card[data-id="${CSS.escape(ev.id)}"]`);
    if (ovCard) {
      const thumb = ovCard.querySelector('.ag-thumb');
      const url = `/api/artifacts/thumb?id=${encodeURIComponent(ev.id)}&h=${encodeURIComponent(ev.thumbHash || Date.now())}`;
      let img = thumb && thumb.querySelector('img.ag-thumb-img');
      if (img) img.src = url;
      else if (thumb) {
        const typo = thumb.querySelector('.ag-typo'); if (typo) typo.remove();
        img = document.createElement('img'); img.className = 'ag-thumb-img'; img.alt = ''; img.src = url;
        thumb.insertBefore(img, thumb.firstChild);
      }
    }
  }

  let changedTimer = 0;
  function onChangedEvent(ev) {
    invalidate((ev && ev.project) || '');
    if (changedTimer) clearTimeout(changedTimer);
    changedTimer = setTimeout(() => {
      changedTimer = 0;
      for (const c of activeControllers) {
        if (!ev || !ev.project || c.allProjects || c.project === ev.project) c.load({ force: true });
      }
    }, 350);
  }

  // Lightweight in-place patch for background metadata inspection (never forces a manifest refetch).
  function onEnrichedEvent(ev) {
    const updates = ev && Array.isArray(ev.items) ? ev.items : [];
    if (!updates.length) return;
    const byId = new Map(updates.map(u => [u.id, u]));
    const applyPatch = list => {
      if (!Array.isArray(list)) return false;
      let hit = false;
      for (const it of list) {
        const u = byId.get(it && it.id);
        if (!u) continue;
        hit = true;
        if (u.kind) it.kind = u.kind;
        if (!it.hasCustomTitle && u.title) it.title = u.title;
        if (!it.hasCustomNote && u.subtitle != null) it.subtitle = u.subtitle;
        if (u.contentSig) it.contentSig = u.contentSig;
        if (u.meta && typeof u.meta === 'object') it.meta = { ...(it.meta || {}), ...u.meta };
      }
      return hit;
    };
    for (const entry of manifestCache.values()) {
      if (entry && entry.data) applyPatch(entry.data.items);
    }
    for (const c of activeControllers) {
      const hit = c.data && applyPatch(c.data.items);
      if (!hit) continue;
      for (const u of updates) {
        const it = c._itemById(u.id);
        if (!it) continue;
        const card = c.hostEl.querySelector(`.ag-card[data-id="${CSS.escape(u.id)}"]`);
        if (!card) continue;
        const titleEl = card.querySelector('.ag-card-title');
        if (titleEl && !c.query) titleEl.textContent = it.title || 'Artifact';
        const typo = card.querySelector('.ag-typo');
        if (typo && !card.querySelector('img.ag-thumb-img')) {
          typo.outerHTML = renderTypoCard(it);
        }
        if (it.kind === 'markdown' && it.meta && it.meta.heroImage && !it.thumbHash) {
          card.dataset.needThumb = '1';
          queueViewportThumb(it.id);
        }
      }
    }
  }

  window.ArtifactGallery = {
    openModal,
    closeModal,
    isOpen,
    openStage,
    closeStage,
    mountPage,
    unmountPage,
    renderOverviewStrip,
    openBeside: openArtifactBeside,
    copyOrPublish: copyOrPublishArtifact,
    referInChat: referArtifactInChat,
    jumpToConversation: jumpToArtifactConversation,
    promoteFile,
    onThumbEvent,
    onEnrichedEvent,
    onChangedEvent,
    invalidate,
    parseQuery,
    scoreItem,
  };
})();
