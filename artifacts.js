/* Artifacts (design/67): widgets in the conversation, previews of code, and
   the artifact panel beside it. What is shown always comes from the
   conversation at the reader's head: a widget's HTML from its tool call, a
   code preview from the answer's text, and files at the version captured on
   the head's path (or the disk, at the conversation's end).

   Everything an artifact renders runs on the preview address, never on this
   page's origin. The host side speaks MCP Apps (spec 2026-01-26): widgets go
   through the sandbox proxy; panel pages load by URL and talk directly. */
(function () {
  'use strict';
  const PROTOCOL = '2026-01-26';
  let config = null, configLoad = null;
  function loadConfig() {
    if (config) return Promise.resolve(config);
    if (!configLoad) configLoad = fetch('/api/artifacts/config').then(r => r.json()).then(c => (config = c)).catch(e => { configLoad = null; throw e; });
    return configLoad;
  }
  // On a device paired through the relay (design/85), the shell around this
  // page carries previews from an address of their own, previews.<relay>.
  const carried = () => window.__anywherePreview || null;
  // The preview address for an artifact, from where this page was opened:
  // its own site on this computer, the tailnet's preview port, the LAN's,
  // or the relay's preview address.
  function previewOrigin(site) {
    if (carried()) return carried().origin;
    const c = config || { port: 7435, tlsPort: 7445, tailnetPort: 8443, base: '' };
    if (c.base) return c.base.replace('{id}', site);
    const h = location.hostname;
    if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1') return `http://${site}.localhost:${c.port}`;
    if (location.protocol === 'https:' && /\.ts\.net$/i.test(h)) return `https://${h}:${c.tailnetPort}`;
    if (location.protocol === 'https:') return `https://${h}:${c.tlsPort}`;
    return `http://${h}:${c.port}`;
  }
  // A frame's page, once the preview address can answer: at once, except
  // through the relay, where the shell first starts what carries it (until
  // then the relay would get the address, which names the conversation and
  // the folder). If it cannot, the frame says why in plain words.
  function loadPreview(frame, url) {
    const a = carried();
    if (!a) { frame.src = url; return; }
    a.ready().then(() => { frame.src = url; }, e => {
      const text = (e && e.message) || 'This preview could not open here.';
      if (frame.isConnected) { const note = document.createElement('p'); note.className = 'art-note'; note.textContent = text; frame.replaceWith(note); return; }
      frame.setAttribute('sandbox', '');
      frame.srcdoc = `<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><body style="font:14px/1.5 system-ui,sans-serif;color:#888;padding:12px;margin:0">${escHtml(text)}</body>`;
    });
  }
  const siteOf = text => { let h = 0x811c9dc5; for (const ch of String(text)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; } return 'w' + h.toString(16).padStart(8, '0'); };
  const escHtml = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // ---- the host's theme, as the standard MCP Apps variables --------------
  function hostContext(extra = {}) {
    const cs = getComputedStyle(document.documentElement);
    const v = name => cs.getPropertyValue(name).trim();
    const bg = v('--bg') || '#ffffff';
    const rgb = (() => { const d = document.createElement('div'); d.style.color = bg; document.body.appendChild(d); const c = getComputedStyle(d).color; d.remove(); return (c.match(/\d+/g) || [255, 255, 255]).map(Number); })();
    const dark = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255 < 0.5;
    const r = v('--r') || '8px';
    const vars = {
      '--color-background-primary': bg, '--color-background-secondary': v('--surface-1') || bg, '--color-background-tertiary': v('--surface-2') || bg,
      '--color-background-inverse': v('--text'), '--color-background-ghost': 'transparent',
      '--color-text-primary': v('--text'), '--color-text-secondary': v('--text-dim'), '--color-text-tertiary': v('--text-faint') || v('--text-dim'),
      '--color-text-inverse': bg, '--color-text-info': v('--accent'), '--color-text-danger': v('--danger') || v('--red'),
      '--color-text-success': v('--success') || v('--green'), '--color-text-warning': v('--warn') || v('--yellow'), '--color-text-ghost': v('--text-faint') || v('--text-dim'),
      '--color-border-primary': v('--border'), '--color-border-secondary': v('--border-strong') || v('--border'),
      '--color-ring-primary': v('--accent'),
      '--font-sans': v('--font') || 'system-ui, sans-serif', '--font-mono': v('--font-mono') || 'ui-monospace, monospace',
      '--border-radius-sm': v('--r-sm') || r, '--border-radius-md': r, '--border-radius-lg': v('--r-menu') || r, '--border-radius-full': '999px',
      '--border-width-regular': '1px',
    };
    for (const k of Object.keys(vars)) if (!vars[k]) delete vars[k];
    const phone = window.matchMedia('(max-width: 700px)').matches;
    return {
      theme: dark ? 'dark' : 'light',
      styles: { variables: vars },
      platform: phone ? 'mobile' : 'web',
      deviceCapabilities: { touch: window.matchMedia('(pointer: coarse)').matches, hover: window.matchMedia('(hover: hover)').matches },
      locale: navigator.language, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      availableDisplayModes: ['inline', 'fullscreen'],
      userAgent: 'chattering',
      ...extra,
    };
  }

  // ---- one host bridge per view ------------------------------------------
  // frame: the <iframe>; origin: its preview origin; html: for the sandbox
  // proxy (widgets, code); displayMode, dims; onSize(height); onFullscreen().
  const bridges = new Set();
  function bridge(frame, opts) {
    const b = { frame, opts, initialized: false };
    const post = m => { try { frame.contentWindow.postMessage({ jsonrpc: '2.0', ...m }, opts.origin); } catch {} };
    const reply = (id, result) => post({ id, result });
    const refuse = (id, code, message) => post({ id, error: { code, message } });
    b.context = () => hostContext({ displayMode: opts.displayMode, containerDimensions: opts.dims ? opts.dims() : undefined,
      toolInfo: opts.toolName ? { tool: { name: opts.toolName } } : undefined });
    b.onMessage = e => {
      if (e.source !== frame.contentWindow || e.origin !== opts.origin) return;
      const m = e.data;
      if (!m || m.jsonrpc !== '2.0') return;
      switch (m.method) {
        case 'ui/notifications/sandbox-proxy-ready':
          if (opts.html != null) post({ method: 'ui/notifications/sandbox-resource-ready', params: { html: opts.html } });
          return;
        case 'ui/initialize':
          return reply(m.id, { protocolVersion: PROTOCOL, hostInfo: { name: 'chattering', version: '1' },
            hostCapabilities: { openLinks: {}, logging: {}, sandbox: { permissions: { clipboardWrite: {} } } }, hostContext: b.context() });
        case 'ui/notifications/initialized':
          b.initialized = true;
          if (opts.toolInput) post({ method: 'ui/notifications/tool-input', params: { arguments: opts.toolInput } });
          if (opts.toolResult) post({ method: 'ui/notifications/tool-result', params: opts.toolResult });
          return;
        case 'ui/notifications/size-changed':
          if (opts.onSize && m.params && Number.isFinite(m.params.height)) opts.onSize(m.params.height, m.params.width);
          return;
        case 'ui/open-link': {
          const url = String(m.params && m.params.url || '');
          if (!/^https?:\/\//i.test(url)) return refuse(m.id, -32602, 'Only web links can be opened');
          window.open(url, '_blank', 'noopener,noreferrer');
          return reply(m.id, {});
        }
        case 'ui/message': {
          // Into the reader's message box, not sent: the person decides.
          const text = m.params && m.params.content && m.params.content.text;
          const box = document.getElementById('agentText') || document.querySelector('.v2-chat-root [data-input]');
          if (!text || !box) return refuse(m.id, -32000, 'There is no message box here');
          box.value = box.value ? box.value.replace(/\s*$/, '') + '\n\n' + text : String(text);
          box.dispatchEvent(new Event('input', { bubbles: true }));
          box.focus();
          return reply(m.id, {});
        }
        case 'ui/request-display-mode': {
          const want = m.params && m.params.mode;
          if (want === 'fullscreen' && opts.onFullscreen) { opts.onFullscreen(); return reply(m.id, { mode: 'fullscreen' }); }
          return reply(m.id, { mode: opts.displayMode });
        }
        case 'ping': return reply(m.id, {});
        case 'notifications/message': console.info('[artifact]', m.params); return;
        default:
          if (m.id != null) refuse(m.id, -32601, (m.method || 'This request') + ' is not supported by Chattering yet');
      }
    };
    window.addEventListener('message', b.onMessage);
    b.changed = () => { if (b.initialized) post({ method: 'ui/notifications/host-context-changed', params: b.context() }); };
    b.dispose = () => {
      window.removeEventListener('message', b.onMessage); bridges.delete(b);
    };
    bridges.add(b);
    return b;
  }
  // Theme changes reach every open view.
  new MutationObserver(() => { for (const b of bridges) b.changed(); })
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-theme-mode', 'style', 'class'] });
  // Views that left the page stop listening.
  setInterval(() => { for (const b of bridges) if (!b.frame.isConnected) b.dispose(); }, 5000);

  // A sandboxed view of some HTML through the MCP Apps proxy.
  function proxyFrame({ html, site, title, displayMode, onSize, onFullscreen, dims, toolInput, toolName }) {
    const origin = previewOrigin(site);
    const frame = document.createElement('iframe');
    frame.className = 'art-frame';
    frame.title = title || 'artifact';
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals allow-pointer-lock');
    frame.setAttribute('allow', 'fullscreen; clipboard-write');
    frame.referrerPolicy = 'no-referrer';
    loadPreview(frame, `${origin}/_c/proxy.html?host=${encodeURIComponent(location.origin)}`);
    bridge(frame, { origin, html, displayMode, onSize, onFullscreen, dims, toolInput, toolName });
    return frame;
  }

  // ---- widgets in the conversation ----------------------------------------
  const INLINE_MAX = () => Math.round(window.innerHeight * 0.8);
  function widgetHtml(key, m) {
    const a = m.artifact || {};
    return `<figure class="art-widget" data-art-key="${escHtml(key)}" data-art-entry="${escHtml(m.eid || '')}" data-art-call="${escHtml(m.id || '')}" data-art-title="${escHtml(a.title || '')}">` +
      `<figcaption><span>${escHtml(a.title || 'Widget')}</span><button type="button" class="art-to-panel" title="Open in the artifact panel">open ⤢</button></figcaption>` +
      `<div class="art-widget-host"><p class="art-note">Loading…</p></div></figure>`;
  }
  function cardHtml(key, m) {
    const a = m.artifact || {};
    const kind = a.type && a.type !== 'auto' ? a.type : '';
    return `<div class="art-card" role="group" aria-label="Artifact" data-art-key="${escHtml(key)}" data-art-path="${escHtml(a.path || '')}" data-art-title="${escHtml(a.title || '')}" data-art-type="${escHtml(a.type || 'auto')}" data-art-node="${escHtml(m.eid || '')}" data-art-call="${escHtml(m.id || '')}"${a.requestFeedback ? ' data-art-feedback="1"' : ''}>` +
      `<span class="art-card-icon" aria-hidden="true">◧</span><span class="art-card-text"><b>${escHtml(a.title || (a.path || '').split(/[\\/]/).filter(Boolean).pop() || 'Artifact')}</b><small>${a.publishedBy ? escHtml(`published by ${a.publishedBy}${a.url ? ' on claude.ai' : ''} · a copy kept here`) : escHtml(a.path || '') + (kind ? ' · ' + escHtml(kind) : '')}</small></span>` +
      // claude.ai does not let other sites show its pages: its own address
      // opens in a new tab; the copy opens here.
      (a.url ? `<a class="art-ext" href="${escHtml(a.url)}" target="_blank" rel="noopener" title="Open it on claude.ai (signed in to your Claude account)">claude.ai ↗</a>` : '') +
      (a.requestFeedback && !a.missing ? `<button type="button" class="primary art-proceed" title="Approve this plan and instruct the agent to proceed">Proceed</button>` : '') +
      (a.missing ? `<small class="art-missing">the page was not found to keep a copy</small>` : `<button type="button" class="art-open">Open</button>`) + `</div>`;
  }
  // What the transcript renderer puts after a group of steps.
  window.artifactCardsHtml = (key, tools) => tools.filter(m => m.artifact).map(m => m.artifact.kind === 'widget' ? widgetHtml(key, m) : cardHtml(key, m)).join('');

  // ---- widgets that outlive a redraw ---------------------------------------
  // A live update replaces the part of the transcript a widget stands in
  // when that part changes (a second widget joins the same steps, a redraw
  // of the conversation). A new frame would load the widget again and lose
  // what the person did in it. So before a part goes, its loaded widgets
  // step aside, still loaded (moveBefore keeps a frame's page; a removal
  // would end it), and the new part's widget for the same call takes that
  // element instead of loading. One not taken back by the end of the update
  // had its call leave the screen: it goes then. A browser without
  // moveBefore loads the widget again, as it always did.
  const canMove = typeof Element.prototype.moveBefore === 'function';
  const kept = new Map(); // widget id → its loaded figure, set aside
  let keepBox = null, releaseTimer = 0;
  // A widget is its call in its conversation: the same while the run streams
  // it (no saved entry yet) and once it is saved.
  const widgetId = fig => `${fig.dataset.artKey}|${fig.dataset.artCall}`;
  // Within root, root included: a live update's new elements can be the
  // widgets and cards themselves (their strip has no wrapper).
  const within = (root, sel) => [...(root.matches && root.matches(sel) ? [root] : []), ...root.querySelectorAll(sel)];
  // key: only the widgets of that conversation (a redraw of another one has
  // nothing to take them back).
  function salvage(node, key) {
    if (!canMove || !node || node.nodeType !== 1 || !node.isConnected) return;
    for (const fig of within(node, '.art-widget[data-loaded]')) {
      if (key && fig.dataset.artKey !== key) continue;
      if (!keepBox) { keepBox = document.createElement('div'); keepBox.className = 'art-kept'; keepBox.hidden = true; }
      if (!keepBox.isConnected) document.body.appendChild(keepBox);
      try { keepBox.moveBefore(fig, null); } catch { continue; } // not movable: it reloads, as before
      kept.set(widgetId(fig), fig);
    }
    // The end of this task: every redraw sets aside and takes back within one.
    if (kept.size && !releaseTimer) releaseTimer = setTimeout(release, 0);
  }
  function release() {
    releaseTimer = 0;
    for (const fig of kept.values()) fig.remove(); // its bridge goes with the frame (the sweep above)
    kept.clear();
  }
  // The new placeholder takes the loaded widget of its call: one set aside,
  // or the one a live run showed while it was being written (the saved
  // conversation now holds that call; the live view goes soon after).
  function adopt(fig) {
    if (!canMove) return false;
    const id = widgetId(fig);
    let old = kept.get(id);
    if (old) kept.delete(id);
    else if (!fig.closest(LIVE)) old = [...document.querySelectorAll(`${LIVE} .art-widget[data-loaded]`)].find(f => widgetId(f) === id) || null;
    if (!old) return false;
    try { fig.parentNode.moveBefore(old, fig); } catch { old.remove(); return false; }
    fig.remove();
    return true;
  }

  // ---- artifacts of a run being written ------------------------------------
  // A run started here is drawn from its live steps until it ends (the saved
  // conversation is drawn once, then). Its artifacts show there as soon as
  // their call has finished: the same cards and widgets, and the panel opens
  // as it does for an artifact that lands in the saved conversation.
  const LIVE = '[data-live-arts]';
  const toolName = name => String(name || '').replace(/^mcp__chattering__/, '');
  // The artifact a finished live step made, as its saved call would say it
  // (server.js reads the same arguments); null when the step made none.
  // Each run event repeats every step, a widget's page included: a finished
  // call is read once.
  const liveRead = new Map(); // (key + '|' + callId) → its artifact, or null
  function liveArtifact(key, b) {
    if (!b || b.kind !== 'tool' || !b.callId || b.phase !== 'done' || b.error) return null;
    const cacheKey = (key || '') + '|' + b.callId;
    if (liveRead.has(cacheKey)) return liveRead.get(cacheKey);
    const a = readLiveArtifact(b);
    liveRead.set(cacheKey, a);
    if (liveRead.size > 1500) liveRead.delete(liveRead.keys().next().value);
    return a;
  }
  function readLiveArtifact(b) {
    const name = toolName(b.name);
    let args = null;
    try { args = JSON.parse(b.rawArgs || ''); } catch {}
    if (name === 'show') {
      // Cut arguments still name a widget: its page is read from the saved call.
      if (!args && !b.argsTruncated) return null;
      return { kind: 'widget', title: String(args?.title || '').slice(0, 120) };
    }
    if (name === 'artifact') {
      if (!args || typeof args.path !== 'string' || !args.path) return null;
      return { kind: 'files', path: args.path, title: String(args.title || '').slice(0, 120), type: typeof args.type === 'string' ? args.type : 'auto' };
    }
    if ((name === 'write' || name === 'edit') && args && typeof args.path === 'string' && args.path) {
      const meta = args.ArtifactMetadata && typeof args.ArtifactMetadata === 'object' ? args.ArtifactMetadata : null;
      const inBrain = /\/brain\/[0-9a-f-]{36}\/(?!\.system_generated\/|scratch\/)/i.test(args.path);
      if (meta && meta.UserFacing === false) return null;
      if (!meta && !inBrain) return null;
      const base = args.path.split(/[\\/]/).filter(Boolean).pop() || 'Artifact';
      const summary = meta && typeof meta.Summary === 'string' ? meta.Summary.trim() : '';
      return {
        kind: 'files',
        path: args.path,
        title: (summary ? summary.split('\n')[0].trim().slice(0, 120) : '') || base,
        type: /\.(md|markdown)$/i.test(base) ? 'markdown' : 'auto',
        ...(meta && meta.RequestFeedback === true ? { requestFeedback: true } : {}),
      };
    }
    return null;
  }
  // The strip of artifacts under a live box of steps: `prev` (the strip drawn
  // last time, or null) brought up to `blocks`; null when there is none.
  // Elements already drawn stay (a loaded widget keeps its page). A call the
  // saved conversation already shows is not drawn twice.
  function liveStrip(prev, key, blocks, { notify = true } = {}) {
    const calls = [];
    for (const b of blocks) { const a = liveArtifact(key, b); if (a) calls.push({ role: 'tool', id: b.callId, eid: '', artifact: a }); }
    const transcript = document.getElementById('conversationTranscript');
    const shown = id => transcript && transcript.querySelector(`[data-art-key="${CSS.escape(key)}"][data-art-call="${CSS.escape(id)}"]`);
    const want = calls.filter(m => !shown(m.id));
    if (!want.length) return null;
    const strip = prev || Object.assign(document.createElement('div'), { className: 'art-live' });
    strip.setAttribute('data-live-arts', '');
    let before = strip.firstElementChild;
    for (const m of want) {
      let el = [...strip.children].find(c => c.dataset.artCall === m.id);
      if (!el) {
        const t = document.createElement('template');
        t.innerHTML = window.artifactCardsHtml(key, [m]);
        el = t.content.firstElementChild;
      }
      if (el !== before) strip.insertBefore(el, before); else before = before.nextElementSibling;
    }
    for (const c of [...strip.children]) {
      if (want.some(m => m.id === c.dataset.artCall)) continue;
      salvage(c); // a loaded widget leaves by itself, to be taken back
      if (c.parentNode === strip) c.remove();
    }
    wire(strip);
    if (notify) noticeLive(key, want);
    else if (key) {
      let known = seenArtifacts.get(key);
      if (!known) { known = new Set(); seenArtifacts.set(key, known); }
      for (const m of want) known.add(m.id);
    }
    return strip;
  }

  // The height each widget last had: one drawn again (where it could not be
  // carried over) takes its place at once, so what is below does not move.
  const sizes = new Map();
  async function mountWidget(fig) {
    fig.dataset.mounted = '1';
    const host = fig.querySelector('.art-widget-host');
    const id = widgetId(fig), known = sizes.get(id);
    if (known) host.style.minHeight = known + 'px';
    try {
      await loadConfig();
      const q = new URLSearchParams({ id: fig.dataset.artKey, call: fig.dataset.artCall });
      if (fig.dataset.artEntry) q.set('entry', fig.dataset.artEntry);
      // A live widget's call reaches the conversation file with its message,
      // which the server reads a moment later: asked again a few times.
      let r, data;
      for (let tries = fig.dataset.artEntry ? 1 : 6, wait = 250; ; wait *= 2) {
        r = await fetch('/api/artifacts/widget?' + q);
        data = await r.json().catch(() => ({}));
        if ((r.ok && !data.error) || --tries <= 0 || r.status !== 404 || !fig.isConnected) break;
        await new Promise(res => setTimeout(res, wait));
      }
      if (!r.ok || data.error) throw Error(data.error || 'The widget could not be read.');
      let height = 0;
      const frame = proxyFrame({
        html: data.html, site: siteOf(fig.dataset.artKey + '|' + fig.dataset.artCall), title: data.title || 'widget', displayMode: 'inline',
        dims: () => ({ width: host.clientWidth, maxHeight: INLINE_MAX() }),
        onSize: h => {
          const want = Math.max(40, Math.min(INLINE_MAX(), Math.ceil(h)));
          if (want !== height) { height = want; frame.style.height = want + 'px'; sizes.set(id, want); }
          host.style.minHeight = '';
        },
        onFullscreen: () => openWidgetInPanel(fig, data),
        toolName: 'show', toolInput: { title: data.title || '' },
      });
      frame.style.height = (known || 160) + 'px';
      host.replaceChildren(frame);
      fig.dataset.loaded = '1'; // only a loaded widget is carried into a new drawing
      fig.querySelector('.art-to-panel').onclick = () => openWidgetInPanel(fig, data);
    } catch (e) {
      host.style.minHeight = '';
      host.innerHTML = `<p class="art-note">${escHtml(e.message)}</p>`;
    }
  }
  function openWidgetInPanel(fig, data) {
    openPanel({ kind: 'html', key: fig.dataset.artKey, title: data.title || 'Widget', html: data.html, site: siteOf(fig.dataset.artKey + '|' + fig.dataset.artCall), source: 'widget' });
  }

  // ---- previews of code in answers ---------------------------------------
  // Open WebUI's rule: an html block starts a page; css and js blocks after it
  // in the same answer join it. An svg block is its own picture.
  function codePage(pre) {
    const msg = pre.closest('.msg');
    const blocks = [...(msg || pre.parentElement).querySelectorAll('pre.md-code[data-lang]')];
    const code = p => (p.querySelector('code') || p).textContent;
    const lang = p => String(p.dataset.lang || '').toLowerCase();
    if (lang(pre) === 'svg' || (lang(pre) === 'xml' && /<svg[\s>]/i.test(code(pre)))) {
      return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;min-height:100%;display:grid;place-items:center;background:var(--color-background-primary,#fff)}svg{max-width:100%;height:auto}</style></head><body>${code(pre)}</body></html>`;
    }
    const at = blocks.indexOf(pre);
    let css = '', js = '';
    for (let i = at + 1; i < blocks.length && lang(blocks[i]) !== 'html'; i++) {
      if (lang(blocks[i]) === 'css') css += code(blocks[i]) + '\n';
      else if (['js', 'javascript'].includes(lang(blocks[i]))) js += code(blocks[i]) + '\n';
    }
    let html = code(pre);
    if (css) html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `<style>${css}</style></head>`) : `<style>${css}</style>` + html;
    if (js) html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `<script>${js}<\/script></body>`) : html + `<script>${js}<\/script>`;
    return html;
  }
  function wireCodePreviews(root) {
    for (const pre of within(root, 'pre.md-code[data-lang]')) {
      const lang = String(pre.dataset.lang || '').toLowerCase();
      const code = (pre.querySelector('code') || pre).textContent;
      if (!(lang === 'html' || lang === 'svg' || (lang === 'xml' && /<svg[\s>]/i.test(code))) || pre.querySelector('.md-preview')) continue;
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'md-preview'; btn.textContent = '▶ preview';
      btn.title = 'Show this code running, in the artifact panel (with the css and js blocks that follow it in this answer)';
      btn.onclick = () => {
        const key = pre.closest('[data-msg-key]')?.dataset.msgKey || (typeof current !== 'undefined' && current?.key) || '';
        const eid = pre.closest('[data-eid]')?.dataset.eid || '';
        openPanel({ kind: 'html', key, title: 'Preview of code in this answer', html: codePage(pre), site: siteOf(key + '|code|' + eid), source: 'code' });
      };
      pre.appendChild(btn);
    }
  }

  // ---- the panel ------------------------------------------------------------
  // The panel is docked (the right column, or a sheet on phones) or floating:
  // a small window over the page, picture in picture, that stays while the
  // person reads on, scrolls, or goes to another conversation or page. It is
  // the same element either way, so a page or a video keeps running when it
  // moves between the two.
  let pane = null, state = null, paneBridge = null, resolveSeq = 0, floating = false;
  const FLOAT_KEY = 'chattering.artifact.float', FLOAT_MIN_W = 220, FLOAT_MIN_H = 150;
  // floatWant: where the person put it (saved per device); floatGeo: that,
  // fitted to the window now. A window made smaller and big again gives the
  // chosen place back.
  let floatGeo = null, floatWant = null;
  // The room a floating window may use: the window less the phone's bottom bar.
  function floatBounds() {
    const bar = document.getElementById('phoneBar');
    const barTop = bar && !bar.hidden && bar.getClientRects().length ? bar.getBoundingClientRect().top : window.innerHeight;
    return { w: window.innerWidth, h: Math.max(FLOAT_MIN_H, Math.min(window.innerHeight, barTop)) };
  }
  // Always whole on screen: a size saved on a bigger window shrinks to fit.
  // chosen: the person moved or sized it, so this is the new wish.
  function placeFloat(g, chosen = false) {
    const b = floatBounds();
    const w = Math.round(Math.max(Math.min(FLOAT_MIN_W, b.w), Math.min(b.w, g.w)));
    const h = Math.round(Math.max(Math.min(FLOAT_MIN_H, b.h), Math.min(b.h, g.h)));
    const x = Math.round(Math.max(0, Math.min(b.w - w, g.x)));
    const y = Math.round(Math.max(0, Math.min(b.h - h, g.y)));
    floatGeo = { x, y, w, h };
    if (chosen || !floatWant) floatWant = { ...floatGeo };
    if (pane) for (const [k, v] of [['--fx', x], ['--fy', y], ['--fw', w], ['--fh', h]]) pane.style.setProperty(k, v + 'px');
  }
  function saveFloat() { if (floatWant) localStorage.setItem(FLOAT_KEY, JSON.stringify(floatWant)); }
  // First time on this device: the top right, under the Files button.
  function defaultFloat() {
    const b = floatBounds(), phone = window.matchMedia('(max-width: 700px)').matches;
    const w = Math.max(FLOAT_MIN_W, Math.min(440, Math.round(b.w * (phone ? 0.64 : 0.32))));
    const h = Math.round(w * 0.66) + 40;
    return { x: b.w - w - 12, y: 60, w, h };
  }
  function applyMode() {
    const shown = !!state;
    document.body.classList.toggle('artifact-open', shown && !floating);
    document.body.classList.toggle('artifact-float', shown && floating);
    if (window.Pair) Pair.apply();
    if (!pane) return;
    // Something live beside the conversation: a file in the editor (a file,
    // or a document artifact at its current version) or a change. It is
    // not floated or reloaded; it goes full page.
    const editing = !!state && (state.kind === 'document' || !!state.editing);
    // Live things (an editor, a change, a folder, the lists) are not floated or reloaded.
    const navigator = !!state && (state.kind === 'folder' || state.kind === 'lists');
    const live = editing || navigator || (!!state && state.kind === 'change');
    pane.classList.toggle('art-live', live);
    pane.dataset.kind = state ? state.kind : '';
    pane.querySelector('[data-art-act="float"]').hidden = live;
    const page = pane.querySelector('[data-art-act="page"]');
    page.hidden = !(editing || (state && window.Beside && Beside.canMiddle(state)));
    page.title = state && state.kind === 'folder' ? 'Open this folder in the middle, full page (Shift+click opens a file there)' : 'Open it full page, in the middle (an editor moves as it is)';
    pane.querySelector('[data-art-act="full"]').hidden = live;
    pane.querySelector('[data-art-act="reload"]').hidden = live;
    // A file has its own ✦ Ask (the change box); the panel's "mention it" is for the rest.
    pane.querySelector('[data-art-act="ask"]').hidden = editing || navigator;
    pane.querySelector('[data-art-act="publish"]').hidden = live || editing || !(state && state.publishable);
    const btn = pane.querySelector('[data-art-act="float"]');
    btn.textContent = floating ? '⇥' : '⧉';
    btn.title = floating ? 'Put back beside the conversation' : 'Float: a small window that stays while you read on';
    btn.setAttribute('aria-label', floating ? 'Dock' : 'Float');
    pane.setAttribute('aria-label', floating ? 'Artifact, floating' : 'Artifact');
    if (floating) {
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem(FLOAT_KEY) || 'null'); } catch {}
      if (!floatWant) floatWant = saved && ['x', 'y', 'w', 'h'].every(k => Number.isFinite(saved[k])) ? saved : null;
      placeFloat(floatWant || defaultFloat());
    }
  }
  function setFloating(on) {
    on = !!on;
    if (on === floating) return;
    floating = on;
    // Docking takes the right column, where only one panel fits.
    applyMode();
    if (window.Beside) Beside.render();
    window.dispatchEvent(new Event('resize'));
  }
  window.addEventListener('resize', () => { if (floating && floatWant) placeFloat(floatWant); });
  // The phone's bar comes and goes with the layout, which the browser reports
  // after the window's resize event: the float is placed again when the bar
  // changes (before that frame is painted). It used to be fitted again only
  // by whatever redrew the page next.
  if (typeof ResizeObserver !== 'undefined') {
    const watchBar = () => {
      const bar = document.getElementById('phoneBar');
      if (!bar) return;
      new ResizeObserver(() => { if (floating && floatWant) placeFloat(floatWant); }).observe(bar);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watchBar); else watchBar();
  }
  function ensurePane() {
    if (pane) return pane;
    pane = document.createElement('aside');
    pane.id = 'artifactPane';
    pane.setAttribute('aria-label', 'Beside');
    pane.innerHTML = `<div class="art-resize" role="separator" aria-orientation="vertical" aria-label="Resize Beside" tabindex="0"></div>
      <div class="art-float-grip" role="separator" aria-label="Resize the floating window" tabindex="0"></div>
      <div class="bs-strip"></div>
      <div class="art-head">
        <button type="button" class="art-close" data-art-act="close" title="Close this tab" aria-label="Close">✕</button>
        <button type="button" class="bs-back" data-art-act="back" hidden><span aria-hidden="true">‹</span><span class="bs-back-name"></span></button>
        <div class="art-titles"><b class="art-title"></b><small class="art-sub"></small></div>
        <span class="art-versions" role="group" aria-label="Versions">
          <button type="button" data-art-act="older" aria-label="Older version">‹</button>
          <select class="art-version" aria-label="Version shown"></select>
          <button type="button" data-art-act="newer" aria-label="Newer version">›</button>
        </span>
        <span class="art-tools">
          <button type="button" class="bs-pin-btn" data-art-act="pin" aria-pressed="false" hidden>📌</button>
          <button type="button" class="art-pair" data-art-act="pair" hidden aria-haspopup="dialog" aria-expanded="false"></button>
          <button type="button" data-art-act="publish" hidden title="Put this version on the web at its own address: a frozen copy, signed by this computer (design/92)">Publish</button>
          <button type="button" data-art-act="ask" title="Ask about this artifact in the message box">Ask</button>
          <button type="button" data-art-act="reload" title="Reload" aria-label="Reload">↻</button>
          <a class="art-newtab" target="_blank" rel="noopener noreferrer" title="Open in its own browser tab" aria-label="Open in a new tab">↗</a>
          <button type="button" data-art-act="float"></button>
          <button type="button" data-art-act="page" hidden title="Open it full page, in the middle (an editor moves as it is)">full page</button>
          <button type="button" data-art-act="tilt" aria-pressed="false">⇄</button>
          <button type="button" data-art-act="full" title="Full screen" aria-label="Full screen">⤢</button>
        </span>
      </div>
      <p class="art-banner" hidden></p>
      <div class="art-body" role="tabpanel" aria-label="What is beside"></div>`;
    document.body.appendChild(pane);
    pane.addEventListener('click', e => {
      const newtabLink = e.target.closest('a.art-newtab');
      if (newtabLink) {
        const bridgeApp = window.ChatteringApp;
        const hasExt = !!(bridgeApp && typeof bridgeApp.openExternal === 'function');
        if (carried() || hasExt) {
          e.preventDefault();
          e.stopPropagation();
          openInBrowser(newtabLink.getAttribute('href') || '', hasExt ? bridgeApp : null);
        }
        return;
      }
      const act = e.target.closest('[data-art-act]')?.dataset.artAct;
      if (act === 'close') closePanel();
      else if (act === 'back') { if (window.Beside) Beside.back(); }
      else if (act === 'pin') { if (window.Beside) Beside.togglePin(); }
      else if (act === 'tilt') { if (window.Pair) Pair.toggle(); }
      else if (act === 'pair') { if (window.Pair) Pair.pickConversation(e.target.closest('[data-art-act]')); }
      else if (act === 'page') toPage();
      else if (act === 'reload') render(true);
      else if (act === 'float') setFloating(!floating);
      else if (act === 'full') { const b = pane.querySelector('.art-body'); (b.requestFullscreen ? b.requestFullscreen() : Promise.reject()).catch(() => pane.classList.toggle('art-max')); }
      else if (act === 'older' || act === 'newer') stepVersion(act === 'older' ? -1 : 1);
      else if (act === 'ask') askAbout();
      else if (act === 'publish' && state && state.publishable && window.SharesUI) SharesUI.openPublication(state.publishable);
    });
    pane.querySelector('.art-version').onchange = e => { if (state) { state.version = e.target.value || null; render(false); } };
    // Resize: drag the left edge; the width is this device's choice.
    const grip = pane.querySelector('.art-resize');
    // Save only a width the window can give: the side list and the
    // conversation's 420px come first (the stylesheet enforces the same).
    const setW = px => {
      const side = document.body.classList.contains('side-layout') ? (document.getElementById('side')?.getBoundingClientRect().width || 0) : 0;
      const w = Math.max(320, Math.min(window.innerWidth - side - 420, px));
      document.body.style.setProperty('--art-w', w + 'px');
      localStorage.setItem('chattering.artifact.width', String(Math.round(w)));
    };
    grip.addEventListener('pointerdown', e => {
      e.preventDefault(); grip.setPointerCapture(e.pointerId); pane.classList.add('art-dragging');
      const move = ev => setW(window.innerWidth - ev.clientX);
      const up = () => { grip.removeEventListener('pointermove', move); pane.classList.remove('art-dragging'); };
      grip.addEventListener('pointermove', move); grip.addEventListener('pointerup', up, { once: true });
    });
    grip.addEventListener('keydown', e => {
      const w = pane.getBoundingClientRect().width;
      if (e.key === 'ArrowLeft') setW(w + 40); else if (e.key === 'ArrowRight') setW(w - 40);
    });
    const saved = Number(localStorage.getItem('chattering.artifact.width'));
    if (saved) document.body.style.setProperty('--art-w', saved + 'px');
    // Floating: the head moves the window, the corner sizes it. Pointer
    // events, so a finger or a pen does the same as the mouse.
    const drag = (handle, geoAt) => handle.addEventListener('pointerdown', e => {
      if (!floating || e.button > 0 || (handle.classList.contains('art-head') && e.target.closest('button, a, select, input'))) return;
      e.preventDefault();
      const start = { ...floatGeo }, sx = e.clientX, sy = e.clientY, stop = new AbortController();
      handle.setPointerCapture(e.pointerId); pane.classList.add('art-dragging');
      handle.addEventListener('pointermove', ev => placeFloat(geoAt(start, ev.clientX - sx, ev.clientY - sy), true), { signal: stop.signal });
      const up = () => { stop.abort(); pane.classList.remove('art-dragging'); saveFloat(); };
      handle.addEventListener('pointerup', up, { signal: stop.signal });
      handle.addEventListener('pointercancel', up, { signal: stop.signal });
    });
    drag(pane.querySelector('.art-head'), (g, dx, dy) => ({ ...g, x: g.x + dx, y: g.y + dy }));
    const corner = pane.querySelector('.art-float-grip');
    drag(corner, (g, dx, dy) => ({ ...g, w: g.w + dx, h: g.h + dy }));
    corner.addEventListener('keydown', e => {
      const step = { ArrowLeft: [-40, 0], ArrowRight: [40, 0], ArrowUp: [0, -40], ArrowDown: [0, 40] }[e.key];
      if (!step || !floatGeo) return;
      e.preventDefault();
      placeFloat({ ...floatGeo, w: floatGeo.w + step[0], h: floatGeo.h + step[1] }, true); saveFloat();
    });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && pane.classList.contains('art-max')) pane.classList.remove('art-max'); });
    return pane;
  }
  // Open the shown artifact/file in the device's external browser (phone Chrome
  // or a standalone tab when connected through Anywhere, where previews.<relay>
  // cannot be loaded outside Chattering's shell). Mints a short-lived signed
  // /b/<cap>/... link on siteHome (or the preview listener).
  async function openInBrowser(fallbackHref, bridgeApp) {
    if (!state) return;
    const openUrl = (url, popup) => {
      if (bridgeApp) {
        try { bridgeApp.openExternal(url); return; } catch {}
      }
      if (popup && !popup.closed) { popup.location.replace(url); return; }
      window.open(url, '_blank', 'noopener,noreferrer');
    };
    // External media URL (not a server-local /api/file/media path): open directly.
    if (state.kind === 'media') {
      const src = String(state.src || '');
      if (/^https?:\/\//i.test(src) && !src.startsWith(location.origin + '/')) {
        openUrl(src, null);
        return;
      }
      try {
        const u = new URL(src, location.href);
        const mediaPath = u.pathname === '/api/file/media' ? u.searchParams.get('path') : '';
        if (!mediaPath) { if (fallbackHref) openUrl(new URL(fallbackHref, location.href).href, null); return; }
        const popup = bridgeApp ? null : window.open('about:blank', '_blank');
        const res = await fetch('/api/artifacts/browser-link', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: 'file', path: mediaPath }),
        });
        const d = await res.json().catch(() => ({}));
        if (!res.ok || !d.url) { if (popup && !popup.closed) popup.close(); throw new Error(d.error || 'Could not create browser link.'); }
        openUrl(d.url, popup);
      } catch (err) {
        if (typeof toast === 'function') toast(err.message || 'Could not open in browser.');
      }
      return;
    }
    const body = state.kind === 'file'
      ? { kind: 'file', path: state.path }
      : {
          id: state.key,
          path: state.path,
          version: state.version || (state.resolved && state.resolved.show) || 'live',
          head: currentHead() || '',
          type: state.type || 'auto',
          title: state.title || '',
        };
    const popup = bridgeApp ? null : window.open('about:blank', '_blank');
    try {
      const res = await fetch('/api/artifacts/browser-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.url) throw new Error(d.error || 'Could not create browser link.');
      openUrl(d.url, popup);
    } catch (err) {
      if (popup && !popup.closed) popup.close();
      if (typeof toast === 'function') toast(err.message || 'Could not open in browser.');
    }
  }
  // ✕ (and Artifacts.closePanel()): the tab shown closes (design/104).
  function closePanel() {
    if (window.Beside) { Beside.close(); return; }
    hidePanel();
  }
  // "full page": the thing shown goes to the middle (an editor moves as it is).
  function toPage() {
    if (window.Beside && Beside.toMiddle()) return;
    const file = state && (state.kind === 'document' ? state.path : state.editing);
    if (!file) return;
    if (typeof fileWsToPage === 'function' && typeof fileWs !== 'undefined' && fileWs && fileWs.path === file && fileWs.placement === 'beside') fileWsToPage(fileWs);
    else if (typeof openLiveFile === 'function') openLiveFile(file, { project: state.project || null });
  }
  // The conversation `key` will find `spec` beside it when it comes on screen.
  function remember(key, spec) {
    if (!key || !spec) return;
    if (window.Beside) Beside.remember(key, spec);
  }
  // The file beside is paired with another conversation (design/83, "which
  // conversation"): the tab now belongs to `key`, the editor stays as it
  // is. A document artifact being edited becomes a plain file: its versions
  // belong to the conversation that made it.
  function rekey(key) {
    if (!state || !key) return;
    const file = state.kind === 'document' ? state.path : state.editing;
    if (!file) return;
    state = state.kind === 'document'
      ? { ...state, key }
      : { kind: 'document', key, path: file, title: String(file).split(/[\\/]/).pop(), project: null, version: null, resolved: null };
    if (window.Beside) {
      const a = Beside.active();
      if (a && a.spec.kind !== 'document') Beside.update({ kind: 'document', path: file, title: state.title, project: null, key });
      Beside.rekey(key);
    }
    applyMode();
    render(false);
  }
  // spec: { kind: 'files', key, path, title, type }, { kind: 'html', key,
  // title, html, site }, { kind: 'media', key, title, src } (a picture),
  // { kind: 'document', path }, { kind: 'file', path } (a PDF, a picture, a
  // video), { kind: 'folder', project, dir… }, { kind: 'lists', view }.
  // It goes to Beside (beside.js), which decides the tab; opts.float: open
  // floating (else it keeps the mode it is in).
  function openPanel(spec, opts = {}) {
    if (!window.Beside) return show(spec, opts);
    const tab = Beside.open(spec, opts);
    if (tab && opts.float != null && spec.kind !== 'document' && spec.kind !== 'change') setFloating(!!opts.float);
    return Promise.resolve(tab);
  }
  // Draw `spec` in the panel: Beside's tab shown. The same thing again (a
  // tab chosen again, a conversation coming back) keeps what is on screen,
  // the editor above all. opts.readOnly: a file's editor is elsewhere (one
  // file is edited at a time); a copy to read is shown.
  async function show(spec, opts = {}) {
    ensurePane();
    // Only what is drawn on the preview address needs its configuration:
    // a file, a folder or the lists show at once.
    if (spec.kind === 'files' || spec.kind === 'html') await loadConfig().catch(() => {});
    const before = state;
    const same = before && before.kind === spec.kind && (before.key || '') === (spec.key || '') && (before.path || '') === (spec.path || '')
      && (before.call || '') === (spec.call || '') && (before.project || '') === (spec.project || '') && (before.view || '') === (spec.view || '') && (before.id || '') === (spec.id || '')
      && !!before.readOnly === !!opts.readOnly && spec.kind !== 'html' && spec.kind !== 'media';
    // What the panel showed is let go (an editor closed or parked, a folder,
    // the lists put back) unless it is the one shown next.
    if (before && !same) letGo(before, spec);
    state = same ? { ...before, ...spec, version: before.version, resolved: before.resolved, readOnly: !!opts.readOnly }
      : { ...spec, version: null, resolved: null, readOnly: !!opts.readOnly };
    // The editor, a change, a folder and the lists live docked, never floating.
    if (['document', 'change', 'folder', 'lists', 'context'].includes(spec.kind)) floating = false;
    else if (opts.float != null) floating = !!opts.float;
    applyMode();
    if (window.Pair && !floating) { if (opts.focus === false) Pair.apply(); else Pair.opened(); }
    await render(!same);
  }
  // The panel stops showing `was` (another thing comes, or it hides).
  function letGo(was, next = null) {
    const keeps = p => next && next.kind === 'document' && next.path === p && !next.readOnly;
    if (window.Pair && was.kind === 'document' && !was.readOnly && !keeps(was.path)) Pair.release(was);
    else if (window.Pair && was.editing && !keeps(was.editing)) Pair.release({ kind: 'document', path: was.editing });
    if (fileReader) { fileReader(); fileReader = null; }
    if (was.kind === 'folder' && typeof fbDisposeBeside === 'function') fbDisposeBeside();
    if (was.kind === 'lists' && typeof parkLists === 'function') parkLists();
    if (was.kind === 'context' && window.ContextFinder) ContextFinder.dispose();
    if (was.kind === 'reading' && readingReader) { readingReader(); readingReader = null; }
  }
  let fileReader = null;
  let readingReader = null; // an item of the reading list beside (design/111)
  function stepVersion(dir) {
    const r = state && state.resolved;
    if (!r) return;
    const list = versionList(r), i = list.findIndex(v => v.id === (state.version || r.show));
    const next = list[i + dir];
    if (next) { state.version = next.id; render(false); }
  }
  function versionList(r) {
    const list = r.versions.map((v, i) => ({ id: v.id, label: `Version ${i + 1} of ${r.versions.length}`, missing: v.missing }));
    if (r.live.exists && (!r.live.same || !list.length)) list.push({ id: 'live', label: list.length ? 'On disk now (changed since)' : 'On disk now' });
    return list;
  }
  function currentHead() {
    return typeof current !== 'undefined' && current && state && current.key === state.key && typeof headOf === 'function' ? headOf(current) : '';
  }
  async function render(reload) {
    if (!state || !pane) return;
    const seq = ++resolveSeq;
    const body = pane.querySelector('.art-body'), banner = pane.querySelector('.art-banner');
    pane.querySelector('.art-title').textContent = (window.Beside ? Beside.label(state)[1] : '') || state.title || 'Artifact';
    const vs = pane.querySelector('.art-versions'), newtab = pane.querySelector('.art-newtab');
    banner.hidden = true;
    if (state.kind === 'media') {
      vs.hidden = true;
      newtab.hidden = /^data:/i.test(state.src || '');
      if (!newtab.hidden) newtab.href = state.src;
      pane.querySelector('.art-sub').textContent = 'picture';
      if (!reload && body.firstChild) return;
      if (paneBridge) { paneBridge.dispose(); paneBridge = null; }
      body.innerHTML = `<div class="art-media"><img alt="${escHtml(state.title || '')}" src="${escHtml(state.src || '')}"></div>`;
      return;
    }
    pane.querySelector('.art-sub').title = state.path || '';
    if (state.kind === 'document' && state.readOnly) {
      vs.hidden = true; newtab.hidden = true;
      pane.querySelector('.art-sub').textContent = shortPath(state.path) + ' · to read';
      if (paneBridge) { paneBridge.dispose(); paneBridge = null; }
      return renderCopy(body, seq);
    }
    if (state.kind === 'document') {
      vs.hidden = true; newtab.hidden = true;
      pane.querySelector('.art-sub').textContent = shortPath(state.path);
      if (paneBridge) { paneBridge.dispose(); paneBridge = null; }
      if (window.Pair) Pair.mountDocument(body, state);
      return;
    }
    if (state.kind === 'file') {
      vs.hidden = true;
      newtab.hidden = false; newtab.href = '/api/file/media?' + new URLSearchParams({ path: state.path });
      pane.querySelector('.art-sub').textContent = shortPath(state.path);
      if (!reload && fileReader && body.dataset.reader === state.path) return;
      if (paneBridge) { paneBridge.dispose(); paneBridge = null; }
      if (fileReader) { fileReader(); fileReader = null; }
      body.dataset.reader = state.path;
      if (typeof mountFileReader === 'function') fileReader = mountFileReader(body, { path: state.path });
      return;
    }
    if (state.kind === 'reading') {
      vs.hidden = true; newtab.hidden = true;
      pane.querySelector('.art-sub').textContent = 'reading list';
      if (paneBridge) { paneBridge.dispose(); paneBridge = null; }
      if (!reload && readingReader && body.dataset.reading === state.id) return;
      if (readingReader) { readingReader(); readingReader = null; }
      body.dataset.reading = state.id;
      if (window.ReadingUI) readingReader = ReadingUI.mountBeside(body, state);
      return;
    }
    if (state.kind === 'folder') {
      vs.hidden = true; newtab.hidden = true;
      pane.querySelector('.art-sub').textContent = (state.project || '') + (state.dir ? ' / ' + state.dir : '');
      if (paneBridge) { paneBridge.dispose(); paneBridge = null; }
      if (typeof fbMountBeside === 'function') fbMountBeside(body, state);
      return;
    }
    if (state.kind === 'context') {
      // The context finder (context-panel.js, design/110): mounted once per
      // showing; it keeps its own state while it stays on screen.
      vs.hidden = true; newtab.hidden = true;
      pane.querySelector('.art-sub').textContent = 'for the next message';
      if (paneBridge) { paneBridge.dispose(); paneBridge = null; }
      if (!reload && body.querySelector('.cf')) return;
      if (window.ContextFinder) ContextFinder.mount(body, state);
      return;
    }
    if (state.kind === 'lists') {
      vs.hidden = true; newtab.hidden = true;
      pane.querySelector('.art-sub').textContent = '';
      if (paneBridge) { paneBridge.dispose(); paneBridge = null; }
      if (typeof mountLists === 'function') mountLists(body, state.view);
      return;
    }
    if (state.kind === 'change') {
      vs.hidden = true; newtab.hidden = true;
      pane.querySelector('.art-sub').textContent = 'this step’s change · ' + shortPath(state.path);
      if (!reload && body.querySelector('.quick-file-view')) return;
      if (paneBridge) { paneBridge.dispose(); paneBridge = null; }
      if (typeof openToolCallFile === 'function') openToolCallFile(state.key, state.path, state.ts, state.anchor, state.call, { host: body });
      return;
    }
    if (state.kind === 'html') {
      vs.hidden = true; newtab.hidden = true;
      pane.querySelector('.art-sub').textContent = state.source === 'code' ? 'code in this answer' : 'widget';
      if (!reload && body.firstChild) return;
      if (paneBridge) { paneBridge.dispose(); paneBridge = null; }
      const frame = proxyFrame({ html: state.html, site: state.site, title: state.title, displayMode: 'fullscreen',
        dims: () => ({ width: body.clientWidth, height: body.clientHeight }) });
      paneBridge = [...bridges].find(b => b.frame === frame) || null;
      body.replaceChildren(frame);
      return;
    }
    let r;
    try {
      const q = new URLSearchParams({ id: state.key, path: state.path, head: currentHead() || '', type: state.type || 'auto', title: state.title || '' });
      const res = await fetch('/api/artifacts/resolve?' + q);
      r = await res.json();
      if (!res.ok || r.error) throw Error(r.error || 'The artifact could not be found.');
    } catch (e) {
      if (seq !== resolveSeq) return;
      body.innerHTML = `<p class="art-note">${escHtml(e.message)}</p>`;
      return;
    }
    if (seq !== resolveSeq || !state) return;
    const before = state.resolved;
    state.resolved = r;
    const list = versionList(r);
    if (state.version && !list.some(v => v.id === state.version)) state.version = null;
    const shown = state.version || r.show;
    const sel = pane.querySelector('.art-version');
    sel.innerHTML = list.map(v => `<option value="${escHtml(v.id)}"${v.id === shown ? ' selected' : ''}>${escHtml(v.label)}${v.id === r.show && !state.version ? ' · this point' : ''}</option>`).join('');
    vs.hidden = list.length < 2;
    const at = list.findIndex(v => v.id === shown);
    vs.querySelector('[data-art-act="older"]').disabled = at <= 0;
    vs.querySelector('[data-art-act="newer"]').disabled = at < 0 || at >= list.length - 1;
    pane.querySelector('.art-sub').textContent = r.relPath + (r.kind ? ' · ' + r.kind : '');
    // What can stand alone on the web: a page (a folder with its index.html)
    // or one picture, document, video or sound. Slides need Chattering's viewer.
    const canPublish = r.exists && window.SharesUI && !(typeof chatteringMe !== 'undefined' && chatteringMe && chatteringMe.scope === 'guest')
      && (r.kind === 'web' || (!r.isDir && ['svg', 'image', 'pdf', 'video', 'audio'].includes(r.kind)));
    state.publishable = canPublish ? { type: 'site', key: state.key, path: r.path, version: shown === 'live' ? null : shown, title: state.title || r.relPath } : null;
    pane.querySelector('[data-art-act="publish"]').hidden = !canPublish;
    const version = list.find(v => v.id === shown);
    if (!r.exists && shown === 'live') { banner.hidden = false; banner.textContent = 'These files are no longer on disk.'; }
    else if (version && version.missing) { banner.hidden = false; banner.textContent = `${version.missing} file${version.missing === 1 ? ' was' : 's were'} not captured in this version (before the folder was an artifact); the disk's copy is shown for ${version.missing === 1 ? 'it' : 'them'}.`; }
    else if (shown === 'live' && r.versions.length && !r.live.same) { banner.hidden = false; banner.textContent = 'Shown as it is on disk now; it changed after the last version in this conversation.'; }
    else if (shown !== 'live' && r.live.exists && !r.live.same && shown === r.show) { banner.hidden = false; banner.textContent = 'Shown as it was at this point of the conversation. The files on disk are different now.'; }
    // The current version of a document or text file opens in the real
    // editor (design/83); an older one stays a page to read, with the way
    // to the current one.
    const lastId = r.versions.length ? r.versions[r.versions.length - 1].id : null;
    const current = r.exists && !r.isDir && (shown === 'live' || (r.live.same && shown === lastId));
    if (['markdown', 'text'].includes(r.kind)) {
      if (current && window.Pair) {
        if (!(typeof fileWs !== 'undefined' && fileWs && fileWs.placement === 'beside' && fileWs.path === r.path && fileWs.frame && fileWs.frame.parentElement === body)) {
          body.dataset.version = shown;
          Pair.mountDocument(body, { key: state.key, path: r.path, project: null });
        }
        if (state.editing !== r.path) { state.editing = r.path; applyMode(); }
        return;
      }
      if (state.editing && window.Pair) { Pair.release({ kind: 'document', path: state.editing }); state.editing = null; applyMode(); }
      if (banner.hidden && r.exists) { banner.hidden = false; banner.textContent = 'An earlier version, to read. The version on disk opens in the editor.'; }
    }
    const same = before && before.cap === r.cap && body.dataset.version === shown && body.firstChild;
    if (same && !reload) return;
    body.dataset.version = shown;
    const origin = previewOrigin(r.site);
    const fileUrl = `${origin}/a/${r.cap}/${shown}/${r.entry ? encodeURIComponent(r.entry) : ''}`;
    newtab.hidden = false; newtab.href = fileUrl;
    if (paneBridge) { paneBridge.dispose(); paneBridge = null; }
    const blob = (file = '') => '/api/artifacts/blob?' + new URLSearchParams({ id: state.key, path: state.path, version: shown, head: r.head || '', ...(file ? { file } : {}) });
    if (['web', 'svg', 'slides', 'folder'].includes(r.kind)) {
      const frame = document.createElement('iframe');
      frame.className = 'art-frame';
      frame.title = state.title || 'artifact';
      frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals allow-pointer-lock');
      frame.setAttribute('allow', 'fullscreen; clipboard-write; autoplay');
      frame.referrerPolicy = 'no-referrer';
      loadPreview(frame, fileUrl);
      paneBridge = bridge(frame, { origin, displayMode: 'fullscreen', dims: () => ({ width: body.clientWidth, height: body.clientHeight }) });
      body.replaceChildren(frame);
    } else if (r.kind === 'pdf') {
      const frame = document.createElement('iframe');
      frame.className = 'art-frame';
      frame.title = 'PDF: ' + (state.title || '');
      const eink = document.documentElement.dataset.themeMode === 'binary' ? '1' : '0';
      frame.src = '/vendor/pdfjs/6.3.289/web/viewer.html?' + new URLSearchParams({ file: blob(), eink });
      body.replaceChildren(frame);
    } else if (r.kind === 'image') {
      body.innerHTML = `<div class="art-media"><img alt="${escHtml(state.title || '')}" src="${escHtml(blob())}"></div>`;
    } else if (r.kind === 'video') {
      body.innerHTML = `<div class="art-media"><video controls preload="metadata" src="${escHtml(blob())}"></video></div>`;
    } else if (r.kind === 'audio') {
      if (fileReader) { fileReader(); fileReader = null; }
      body.innerHTML = '<div class="art-media"></div>';
      const box = body.firstElementChild;
      if (typeof mountAudioPlayer === 'function') {
        const player = mountAudioPlayer(box, { url: blob(), name: state.title || r.relPath || 'Audio', place: state.path ? { path: state.path } : null });
        fileReader = player.dispose;
      } else {
        box.innerHTML = `<audio controls preload="metadata" src="${escHtml(blob())}"></audio>`;
      }
    } else {
      const res = await fetch(blob());
      const text = res.ok ? await res.text() : 'Could not read this file.';
      if (seq !== resolveSeq) return;
      const div = document.createElement('div');
      div.className = 'art-read';
      if (r.kind === 'markdown' && typeof mdRender === 'function') div.innerHTML = `<div class="md">${mdRender(text, '')}</div>`;
      else div.innerHTML = `<pre>${escHtml(text)}</pre>`;
      body.replaceChildren(div);
    }
  }
  // A file whose editor is elsewhere: its text, to read, and the way to edit it.
  async function renderCopy(body, seq) {
    const path = state.path;
    body.innerHTML = `<div class="art-read bs-copy"><p class="art-note bs-copy-note" role="status"></p><div class="bs-copy-body">Loading…</div></div>`;
    const paintNote = () => {
      const note = body.querySelector('.bs-copy-note');
      if (!note) return;
      const other = typeof fileWs !== 'undefined' && fileWs && fileWs.placement !== 'beside' ? fileWs.path : '';
      const name = p => escHtml(String(p).split(/[\\/]/).pop());
      note.innerHTML = (other === path ? `<b>${name(path)}</b> is open in the middle. `
        : other ? `One file is edited at a time, and <b>${name(other)}</b> is open in the middle. ` : '')
        + `This is ${other === path ? 'it' : 'the file'} as it is on disk, to read. <button type="button" class="bs-copy-edit">Edit it here</button>`;
      note.querySelector('.bs-copy-edit').onclick = () => { if (window.Beside) Beside.editHere(); };
    };
    paintNote();
    try {
      const d = await (await fetch('/api/file/read?' + new URLSearchParams({ path }))).json();
      if (seq !== resolveSeq || !state || state.path !== path || !state.readOnly) return;
      if (d.error) throw Error(d.error);
      const host = body.querySelector('.bs-copy-body');
      if (/\.(md|markdown|mdx|qmd|rmd)$/i.test(path) && typeof mdRender === 'function') host.innerHTML = `<div class="md">${mdRender(d.text, '')}</div>`;
      else host.innerHTML = `<pre>${escHtml(d.text)}</pre>`;
    } catch (e) { const host = body.querySelector('.bs-copy-body'); if (host) host.textContent = 'Could not read this file: ' + e.message; }
    // The file in the middle has its name by now (it opens right after this one closed).
    paintNote();
  }
  function askAbout() {
    if (!state) return;
    const r = state.resolved;
    const where = !r ? '' : (state.version || r.show) === 'live' ? ' (as it is on disk now)' : ` (version ${r.versions.findIndex(v => v.id === (state.version || r.show)) + 1} of ${r.versions.length})`;
    const ref = state.kind === 'document' ? `About the file ${state.path}: `
      : state.kind === 'change' ? `About this change to ${state.path}: `
      : state.kind === 'files' ? `About the artifact ${r ? r.relPath : state.path}${where}: `
      : state.kind === 'media' ? `About the image ${state.title}: `
      : `About the ${state.source === 'code' ? 'code preview' : 'widget'} "${state.title}": `;
    if (window.__chatteringV2 && window.__chatteringV2.mainComposer && typeof viewKind !== 'undefined' && viewKind === 'v2') {
      window.__chatteringV2.mainComposer.setText(ref, { append: true });
      window.__chatteringV2.mainComposer.focus();
      return;
    }
    const box = document.getElementById('agentText');
    if (!box) return;
    box.value = box.value ? box.value.replace(/\s*$/, '') + '\n\n' + ref : ref;
    box.dispatchEvent(new Event('input', { bubbles: true }));
    box.focus();
  }

  // ---- following the conversation -----------------------------------------
  const seenArtifacts = new Map(); // key → ids of artifact calls already known
  function artifactCallsOf(d) { return (d.messages || []).filter(m => m.role === 'tool' && m.artifact && m.artifact.kind === 'files' && m.id); }
  // Called after the transcript renders or the head moves.
  function wire(root) {
    root = root || document.getElementById('conversationTranscript');
    if (!root) return;
    const widgets = within(root, '.art-widget:not([data-mounted])'), cards = within(root, '.art-card');
    // Read ahead only where an artifact is: a live update wires many small
    // parts, and a failing read would otherwise be asked again for each.
    if (widgets.length || cards.length) loadConfig().catch(() => {});
    for (const fig of widgets) if (!adopt(fig)) mountWidget(fig);
    for (const card of cards) {
      // A copy that could not be kept (claude.ai's page gone) has no Open.
      const open = card.querySelector('.art-open');
      if (open) open.onclick = () => openPanel({ kind: 'files', key: card.dataset.artKey, path: card.dataset.artPath, title: card.dataset.artTitle, type: card.dataset.artType });
      const proceed = card.querySelector('.art-proceed');
      if (proceed) proceed.onclick = () => {
        const msg = 'Proceed with the implementation plan.';
        if (window.__chatteringV2 && window.__chatteringV2.mainComposer && typeof viewKind !== 'undefined' && viewKind === 'v2') {
          proceed.disabled = true;
          window.__chatteringV2.mainComposer.setText(msg);
          window.__chatteringV2.mainComposer.submit().finally(() => { proceed.disabled = false; });
        } else if (window.LiveTerminal && document.querySelector(`[data-live-terminal="1"][data-conversation-key="${CSS.escape(card.dataset.artKey)}"]`)) {
          proceed.disabled = true;
          LiveTerminal.sendTo(card.dataset.artKey, msg).finally(() => { proceed.disabled = false; });
        } else if (typeof headlessSendFromComposer === 'function') {
          headlessSendFromComposer(document.getElementById('agentRun') || proceed, msg);
        }
      };
      card.classList.toggle('art-card-open', !!(state && state.kind === 'files' && state.key === card.dataset.artKey && state.path === card.dataset.artPath));
    }
    wireCodePreviews(root);
  }
  function onConversation(d) {
    if (!d || !d.key) return;
    const calls = artifactCallsOf(d);
    const known = seenArtifacts.get(d.key);
    // Calls a live run already showed stay known.
    seenArtifacts.set(d.key, new Set([...calls.map(m => m.id), ...(known || [])]));
    if (known) {
      // A new artifact landed while this conversation is open: show it, or
      // offer it (design/104: it never takes the screen from what is in use).
      const fresh = calls.filter(m => !known.has(m.id));
      const last = fresh[fresh.length - 1];
      if (last) return showFresh(d.key, last.artifact);
    }
    // The head moved or the conversation came back: an artifact of it shown
    // now follows the version at the head.
    if (state && state.key === d.key && state.kind === 'files' && !state.editing) render(false);
  }
  // A new artifact of the conversation on screen: beside it, by itself. On a
  // phone the panel covers the conversation, so it waits behind the pill.
  function showFresh(key, a) {
    const spec = { kind: 'files', key, path: a.path, title: a.title, type: a.type };
    if (!window.Beside) return show(spec);
    const narrow = window.matchMedia('(max-width: 700px)').matches;
    return Beside.open(spec, { auto: true, origin: 'middle', focus: !narrow });
  }
  // Artifacts a live run made in the conversation on screen: the newest one
  // opens, under the rules above, and each is known from then on (the saved
  // conversation does not open it a second time).
  function noticeLive(key, calls) {
    const inV1 = typeof current !== 'undefined' && current && current.key === key;
    const inV2 = typeof viewKind !== 'undefined' && viewKind === 'v2' && typeof activeRel !== 'undefined' && activeRel === key;
    if (!inV1 && !inV2) return;
    let known = seenArtifacts.get(key);
    if (!known && inV2) { known = new Set(); seenArtifacts.set(key, known); }
    if (!known) return; // not followed yet: onConversation decides
    const fresh = calls.filter(m => m.artifact.kind === 'files' && !known.has(m.id));
    if (!fresh.length) return;
    for (const m of fresh) known.add(m.id);
    showFresh(key, fresh[fresh.length - 1].artifact);
  }
  // The head moved (a card, an arrow, the tree): the version follows.
  function onHeadChange() {
    const activeKey = (typeof viewKind !== 'undefined' && viewKind === 'v2' && typeof activeRel !== 'undefined')
      ? activeRel
      : (typeof current !== 'undefined' && current ? current.key : '');
    if (state && state.kind === 'files' && activeKey && activeKey === state.key) { state.version = null; render(false); }
  }
  // Nothing beside here (Beside put away, or no tab follows this place):
  // the panel goes; Beside keeps its tabs. opts.keepEditor: the file editor
  // shown leaves with its frame (going full page), it is not closed.
  function hidePanel({ keepEditor = false } = {}) {
    // Already away: nothing to undo (this runs at every move of the middle).
    if (!state && !document.body.classList.contains('artifact-open') && !document.body.classList.contains('artifact-float')) return;
    if (paneBridge) { paneBridge.dispose(); paneBridge = null; }
    const was = state;
    state = null; floating = false;
    if (was) {
      if (keepEditor && was.kind === 'document') { /* the frame moves on its own */ }
      else letGo(was);
    }
    document.body.classList.remove('artifact-open', 'artifact-float');
    if (pane) { if (!keepEditor) pane.querySelector('.art-body').replaceChildren(); pane.classList.remove('art-max', 'art-live'); }
    if (window.Pair) Pair.closed();
  }
  // The file beside closed by itself (another file opened full page): its
  // tab shows a copy to read (Beside.displaced); without Beside, the panel goes.
  function hideFor(st) {
    if (state !== st) return;
    if (window.Beside) { Beside.displaced(st.path); return; }
    state = null; floating = false;
    document.body.classList.remove('artifact-open', 'artifact-float');
    if (pane) { pane.querySelector('.art-body').replaceChildren(); pane.classList.remove('art-max', 'art-live'); }
    if (window.Pair) Pair.closed();
  }
  // Leaving a conversation: Beside decides what stays (beside.js follows the route).
  function onLeaveConversation() {}

  const shortPath = p => typeof shortFilePath === 'function' ? shortFilePath(p) : String(p || '').replace(/^\/home\/[^/]+/, '~');

  window.Artifacts = { wire, salvage, liveStrip, openPanel, closePanel, show, hide: hidePanel, hideFor, remember, rekey, onConversation, onHeadChange, onLeaveConversation, previewOrigin, loadConfig, hostContext, codePage, setFloating, state: () => state, floating: () => floating };
})();

/* ---- the artifact library (design/67) --------------------------------------
   Every artifact any visible conversation made, from the conversation list
   the app already holds: each conversation's index entry carries its
   artifacts, kept current by the server's watcher, so this list needs no scan
   and follows live updates like the conversation list does. */
(function () {
  'use strict';
  const escHtml = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const KINDS = {
    web: ['◧', 'page'], slides: ['▭', 'slides'], pdf: ['▤', 'PDF'], markdown: ['¶', 'document'], image: ['▣', 'picture'],
    svg: ['◇', 'drawing'], video: ['▶', 'video'], audio: ['♪', 'audio'], widget: ['◫', 'inline'], folder: ['▦', 'folder'], text: ['≡', 'text'],
  };
  function kindOf(a) {
    if (a.widget) return 'widget';
    if (a.type && a.type !== 'auto' && KINDS[a.type]) return a.type;
    const ext = (String(a.path).match(/\.([a-z0-9]+)$/i) || [])[1];
    if (!ext) return 'web';
    const e = ext.toLowerCase();
    if (['html', 'htm'].includes(e)) return 'web';
    if (e === 'pdf') return 'pdf';
    if (['md', 'markdown'].includes(e)) return 'markdown';
    if (e === 'svg') return 'svg';
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp'].includes(e)) return 'image';
    if (['mp4', 'm4v', 'webm', 'ogv', 'mov'].includes(e)) return 'video';
    if (['mp3', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'flac', 'weba'].includes(e)) return 'audio';
    return 'text';
  }
  const idOf = it => it.widget ? 'w|' + it.key + '|' + it.call : 'f|' + it.path;
  // Newest first. A file artifact touched by several conversations is one
  // item: the newest conversation opens it; the others are counted.
  function items({ project = '', query = '', filter = 'all' } = {}) {
    const list = typeof sessions !== 'undefined' && Array.isArray(sessions) ? sessions : [];
    const byPath = new Map(), out = [];
    const q = String(query || '').trim().toLowerCase();
    for (const s of list) {
      if (!s || !Array.isArray(s.artifacts) || s.mirror || s.hiddenFanout) continue;
      const proj = typeof projectOf === 'function' ? projectOf(s) : s.project || '';
      if (project && proj !== project) continue;
      const conv = String(s.title || s.timelineTitle || 'conversation').replace(/\s+/g, ' ').slice(0, 90);
      for (const a of s.artifacts) {
        const it = { ...a, key: s.key, project: proj, conversation: conv, kind: kindOf(a) };
        if (filter === 'files' && it.widget) continue;
        if (filter === 'inline' && !it.widget) continue;
        if (q) {
          const hay = `${it.title} ${it.path || ''} ${conv} ${proj}`.toLowerCase();
          if (!q.split(/\s+/).every(tok => hay.includes(tok))) continue;
        }
        if (it.widget) { out.push(it); continue; }
        const prev = byPath.get(it.path);
        if (!prev) { it.conversations = 1; byPath.set(it.path, it); continue; }
        const newer = String(it.ts || '') > String(prev.ts || '') ? it : prev;
        newer.conversations = prev.conversations + 1;
        byPath.set(it.path, newer);
      }
    }
    return [...byPath.values(), ...out].sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')));
  }
  function find(id) {
    return items().find(it => idOf(it) === id) || null;
  }
  // Which artifact a file belongs to (for the ◧ mark in the Files list).
  function ownerOfPath(file) {
    let best = null;
    for (const it of items()) {
      if (it.widget || !file) continue;
      if (pathWithin(file, it.path)) if (!best || it.path.length > best.path.length) best = it;
    }
    return best;
  }
  const age = ts => { if (!ts) return ''; const ms = Date.now() - Date.parse(ts); return typeof tinyAge === 'function' ? tinyAge(ms) : new Date(ts).toLocaleDateString(); };
  function rowHtml(it, { showProject = true } = {}) {
    const [icon, label] = KINDS[it.kind] || KINDS.text;
    const where = [showProject && it.project && typeof LOOSE_PROJECT !== 'undefined' && it.project !== LOOSE_PROJECT ? it.project : '', it.conversation].filter(Boolean).join(' · ');
    const more = it.conversations > 1 ? ` · ${it.conversations} conversations` : it.n > 1 ? ` · opened ${it.n}×` : '';
    const tip = (it.widget ? 'Inline in ' : 'Made in ') + it.conversation + (it.path ? '\n' + it.path : '') + (it.ts ? '\n' + new Date(it.ts).toLocaleString() : '');
    return `<div class="ag-row art-lib-row" data-art-lib="${escHtml(idOf(it))}" title="${escHtml(tip)}">` +
      `<button type="button" class="ag-main art-lib-open"><span class="ag-title"><span class="art-lib-kind" aria-label="${escHtml(label)}">${icon}</span><span>${escHtml(it.title || 'Artifact')}</span><span class="ag-age">${escHtml(age(it.ts))}</span></span>` +
      `<span class="ag-sub"><span class="ag-dir">${escHtml(label + (where ? ' · ' + where : '') + more)}</span></span></button></div>`;
  }
  let listState = { filter: 'all', query: '' };
  function panelHtml(project) {
    const all = items({ project, query: listState.query, filter: listState.filter });
    const rows = (typeof panelListRows === 'function' ? panelListRows('artifacts', all) : all).map(it => rowHtml(it, { showProject: !project })).join('');
    const chips = [['all', 'all'], ['files', 'files'], ['inline', 'inline']].map(([v, l]) =>
      `<button type="button" data-art-lib-filter="${v}" class="${listState.filter === v ? 'on' : ''}" aria-pressed="${listState.filter === v}">${l}</button>`).join('');
    const empty = listState.query || listState.filter !== 'all' ? 'No artifact matches.' : 'No artifacts yet. When an agent makes a page, an app, slides or a document, it appears here.';
    const galleryBar = window.ArtifactGallery
      ? `<div class="ag-beside-bar"><span class="dim">${all.length} artifact${all.length === 1 ? '' : 's'}</span><button type="button" data-art-open-gallery="${escHtml(project || '')}" title="Open visual gallery with previews, filters &amp; present mode (Shift+A / Alt+A)">⊞ Visual gallery</button></div>`
      : '';
    return `<div class="art-lib">${galleryBar}<div class="ag-files-head"><input type="search" class="art-lib-search" placeholder="Find an artifact" aria-label="Find an artifact" value="${escHtml(listState.query)}"><span class="ag-scope" role="group" aria-label="Kind">${chips}</span></div>` +
      (rows || `<div class="ag-empty">${escHtml(empty)}</div>`) + (typeof panelListMore === 'function' ? panelListMore('artifacts', all.length) : '') + '</div>';
  }
  // Open an artifact where it was made: its conversation, read at the
  // message that made it, and the artifact in the panel.
  async function openItem(it) {
    if (!it) return;
    // Land on the card (or widget) in the answer that made it. If that answer
    // is on another branch, reading moves there first.
    const sel = () => it.widget
      ? `.art-widget[data-art-call="${CSS.escape(it.call || '')}"]`
      : `.art-card[data-art-node="${CSS.escape(it.eid || '')}"], .art-card[data-art-call="${CSS.escape(it.call || '')}"]`;
    if (typeof open === 'function') await open(it.key, 'bottom');
    const inV2 = typeof viewKind !== 'undefined' && viewKind === 'v2';
    const inV1 = typeof current !== 'undefined' && current && current.key === it.key;
    if (!inV2 && !inV1) return;
    if (!inV2 && !document.querySelector(sel()) && it.eid && typeof moveReading === 'function') await moveReading(it.key, it.eid, { anchor: null });
    const mark = document.querySelector(sel());
    if (mark) { mark.scrollIntoView({ block: 'center' }); mark.classList.add('art-found'); setTimeout(() => mark.classList.remove('art-found'), 1600); }
    if (it.widget) {
      const r = await fetch('/api/artifacts/widget?' + new URLSearchParams({ id: it.key, entry: it.eid, call: it.call }));
      const data = await r.json().catch(() => ({}));
      if (!r.ok || data.error) return typeof errToast === 'function' && errToast(data.error || 'That widget could not be read.');
      return Artifacts.openPanel({ kind: 'html', key: it.key, title: data.title || it.title, html: data.html, site: 'w' + (it.call || '').replace(/[^a-z0-9]/gi, '').slice(-12).toLowerCase(), source: 'widget' });
    }
    return Artifacts.openPanel({ kind: 'files', key: it.key, path: it.path, title: it.title, type: it.type || 'auto' });
  }
  // Delegated events for any host that shows library rows.
  function wireHost(host, rerender) {
    if (!host || host.dataset.artLibWired) return;
    host.dataset.artLibWired = '1';
    host.addEventListener('click', e => {
      const gal = e.target.closest('[data-art-open-gallery]');
      if (gal && window.ArtifactGallery) { e.stopPropagation(); ArtifactGallery.openModal({ project: gal.dataset.artOpenGallery || undefined }); return; }
      const row = e.target.closest('[data-art-lib]');
      if (row) { e.stopPropagation(); openItem(find(row.dataset.artLib)); return; }
      const mark = e.target.closest('[data-art-owner]');
      if (mark) { e.stopPropagation(); openItem(find(mark.dataset.artOwner)); return; }
      const f = e.target.closest('[data-art-lib-filter]');
      if (f) { e.stopPropagation(); listState.filter = f.dataset.artLibFilter; if (typeof panelListLimits !== 'undefined') panelListLimits.delete('artifacts'); rerender(); }
    }, true);
    host.addEventListener('input', e => {
      if (!e.target.classList.contains('art-lib-search')) return;
      listState.query = e.target.value;
      const at = e.target.selectionStart;
      rerender();
      const box = host.querySelector('.art-lib-search');
      if (box) { box.focus({ preventScroll: true }); try { box.setSelectionRange(at, at); } catch {} }
    });
  }
  function ownerMarkHtml(file) {
    const it = ownerOfPath(file);
    return it ? `<button type="button" class="art-owner" data-art-owner="${escHtml(idOf(it))}" title="Part of the artifact “${escHtml(it.title)}” — open it">◧</button>` : '';
  }
  function projectSectionHtml(project) {
    const all = items({ project });
    if (!all.length) return '';
    const shown = all.slice(0, 9);
    return `<section class="psection part-lib" id="pArtifacts"><h3>artifacts <span class="dim">made by agents in this project</span></h3>` +
      `<div class="art-lib-grid">${shown.map(it => rowHtml(it, { showProject: false })).join('')}</div>` +
      (all.length > shown.length ? `<button type="button" class="ghost" data-art-lib-all>all ${all.length} artifacts</button>` : '') + `</section>`;
  }
  Object.assign(window.Artifacts, { library: { items, find, openItem, panelHtml, wireHost, ownerMarkHtml, projectSectionHtml, kindOf } });
})();
