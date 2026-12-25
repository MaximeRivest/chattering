// Chattering Trace Studio — Complete Conversation Trace, Zoomable Context Map,
// and Exact Provider Wire Renderer (all 5 harnesses: Antigravity, Claude Code,
// Pi, Codex, Muse + MasterNotebook fallback).
//
// Supports BOTH:
//   - Full-workspace Trace Studio (default)
//   - Docked side-by-side Split view beside the live chat timeline
// Works cleanly in Light, Dark, and 1-bit Binary E-Ink themes + mobile.

import { api } from './state.js';
import { esc } from './markdown.js';
import { fmtTokens, fmtDelta } from './usage.js';

const KIND_META = {
  system:      { short: 'SYS',  label: 'System Prompt' },
  tool_def:    { short: 'TOOL', label: 'Tools' },
  context:     { short: 'CTX',  label: 'Context' },
  injection:   { short: 'INJ',  label: 'Injections' },
  compaction:  { short: 'CMP',  label: 'Compaction' },
  user:        { short: 'USR',  label: 'User' },
  thinking:    { short: 'THK',  label: 'Thinking' },
  assistant:   { short: 'AST',  label: 'Assistant' },
  tool_call:   { short: 'CALL', label: 'Tool Calls' },
  tool_result: { short: 'RES',  label: 'Tool Results' },
  image:       { short: 'IMG',  label: 'Images' },
};

function kindShort(kind) {
  return (KIND_META[kind] && KIND_META[kind].short) || String(kind || 'MSG').slice(0, 4).toUpperCase();
}

function numFmt(n) {
  const v = Number(n || 0);
  return Number.isFinite(v) ? Math.round(v).toLocaleString() : '0';
}

function fmtBytes(n) {
  const b = Number(n || 0);
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(b >= 10240 ? 0 : 1)} KB`;
  return `${b} B`;
}

function fmtTokMark(tokens, exact = true) {
  const s = fmtTokens(tokens || 0, true) || '0';
  return exact ? s : `~${s}`;
}

function formatWirePath(wp) {
  if (!Array.isArray(wp) || !wp.length) return '';
  return wp.map((seg, i) => (typeof seg === 'number' ? `[${seg}]` : (i === 0 ? seg : `.${seg}`))).join('');
}

function highlightEsc(text, query) {
  const s = String(text == null ? '' : text);
  const q = String(query || '').trim();
  if (!q || q.length < 2) return esc(s);
  const escRe = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(escRe, 'gi');
  let out = '';
  let last = 0;
  let m;
  let hits = 0;
  while ((m = re.exec(s)) !== null && hits < 80) {
    if (m.index > last) out += esc(s.slice(last, m.index));
    out += `<mark class="ts-hl">${esc(m[0])}</mark>`;
    last = m.index + m[0].length;
    hits++;
  }
  if (last < s.length) out += esc(s.slice(last));
  return out;
}

function sectionMatchesQuery(sec, qLower) {
  if (!qLower) return true;
  if (!sec) return false;
  if (String(sec.label || '').toLowerCase().includes(qLower)) return true;
  if (String(sec.sublabel || '').toLowerCase().includes(qLower)) return true;
  if (String(sec.preview || '').toLowerCase().includes(qLower)) return true;
  if (String(sec.content || '').toLowerCase().includes(qLower)) return true;
  if (Array.isArray(sec.children)) {
    return sec.children.some(ch => sectionMatchesQuery(ch, qLower));
  }
  return false;
}

function findSectionInTree(sections, id) {
  for (const s of sections || []) {
    if (!s) continue;
    if (s.id === id) return s;
    if (Array.isArray(s.children) && s.children.length) {
      const hit = findSectionInTree(s.children, id);
      if (hit) return hit;
    }
  }
  return null;
}

function findPathToSection(sections, targetId, trail = []) {
  for (const s of sections || []) {
    if (!s) continue;
    const next = [...trail, s];
    if (s.id === targetId) return next;
    if (Array.isArray(s.children) && s.children.length) {
      const found = findPathToSection(s.children, targetId, next);
      if (found) return found;
    }
  }
  return null;
}

function getAtWirePath(obj, wp) {
  if (!Array.isArray(wp) || !wp.length) return obj;
  let cur = obj;
  for (const seg of wp) {
    if (cur == null) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function pathsEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function isPathPrefix(prefix, full) {
  if (!Array.isArray(prefix) || !Array.isArray(full) || prefix.length > full.length) return false;
  for (let i = 0; i < prefix.length; i++) if (prefix[i] !== full[i]) return false;
  return true;
}

// Render interactive collapsible JSON tree that stays fast even on 500KB+ payloads
// by folding long base64/signature strings and deeply nested nodes cleanly, while
// auto-expanding and highlighting the currently selected section's `wirePath`!
function renderJsonTreeHtml(value, { path = [], focusPath = null, depth = 0, maxDepth = 3 } = {}) {
  const isFocus = focusPath && pathsEqual(path, focusPath);
  const onFocusBranch = focusPath && isPathPrefix(path, focusPath);
  const focusAttr = isFocus ? ' data-ts-wire-focus="1"' : '';
  const focusCls = isFocus ? ' is-wire-focus' : '';

  if (value === null) return `<span class="ts-j-null${focusCls}"${focusAttr}>null</span>`;
  if (typeof value === 'boolean') return `<span class="ts-j-bool${focusCls}"${focusAttr}>${value ? 'true' : 'false'}</span>`;
  if (typeof value === 'number') return `<span class="ts-j-num${focusCls}"${focusAttr}>${value}</span>`;
  if (typeof value === 'string') {
    const isB64 = value.length > 600 && /^[A-Za-z0-9+/=_-]{200,}$/.test(value.slice(0, 220));
    const isHuge = value.length > 1800;
    if (isB64 || isHuge) {
      const label = isB64
        ? `base64 / signature · ${fmtBytes(value.length)}`
        : `${value.length.toLocaleString()} chars · ${value.split('\n').length} lines`;
      const preview = value.slice(0, 140).replace(/\n/g, '\\n');
      return `<details class="ts-j-str-fold${focusCls}"${focusAttr}${isFocus ? ' open' : ''}><summary><span class="ts-j-str">"${esc(preview)}…"</span> <span class="ts-j-meta">(${esc(label)})</span></summary><pre class="ts-j-str-full">${esc(value)}</pre></details>`;
    }
    return `<span class="ts-j-str${focusCls}"${focusAttr}>${esc(JSON.stringify(value))}</span>`;
  }

  if (Array.isArray(value)) {
    if (!value.length) return `<span class="ts-j-punc${focusCls}"${focusAttr}>[]</span>`;
    const shouldOpen = isFocus || onFocusBranch || depth < 1 || (depth < 2 && value.length <= 6);
    const itemsHtml = value.map((item, idx) => {
      const childPath = [...path, idx];
      const itemFocus = focusPath && pathsEqual(childPath, focusPath);
      const roleTag = item && typeof item === 'object' && (item.role || item.name || item.type)
        ? `<span class="ts-j-tag">${esc(item.role || item.name || item.type)}</span>`
        : '';
      return `<div class="ts-j-row${itemFocus ? ' is-wire-focus' : ''}"${itemFocus ? ' data-ts-wire-focus="1"' : ''}><span class="ts-j-idx">[${idx}]</span>${roleTag} ${renderJsonTreeHtml(item, { path: childPath, focusPath, depth: depth + 1, maxDepth })}</div>`;
    }).join('');
    return `<details class="ts-j-node${focusCls}"${focusAttr} ${shouldOpen ? 'open' : ''}><summary><span class="ts-j-punc">[</span> <span class="ts-j-meta">${value.length} item${value.length === 1 ? '' : 's'}</span> <span class="ts-j-punc">]</span></summary><div class="ts-j-kids">${itemsHtml}</div></details>`;
  }

  if (typeof value === 'object') {
    const keys = Object.keys(value);
    if (!keys.length) return `<span class="ts-j-punc${focusCls}"${focusAttr}>{}</span>`;
    const shouldOpen = isFocus || onFocusBranch || depth < 1 || (depth < maxDepth && keys.length <= 8);
    const previewKeys = keys.slice(0, 5).join(', ') + (keys.length > 5 ? ', …' : '');
    const rowsHtml = keys.map(k => {
      const childPath = [...path, k];
      const childFocus = focusPath && pathsEqual(childPath, focusPath);
      return `<div class="ts-j-row${childFocus ? ' is-wire-focus' : ''}"${childFocus ? ' data-ts-wire-focus="1"' : ''}><span class="ts-j-key">${esc(JSON.stringify(k))}</span><span class="ts-j-punc">: </span>${renderJsonTreeHtml(value[k], { path: childPath, focusPath, depth: depth + 1, maxDepth })}</div>`;
    }).join('');
    return `<details class="ts-j-node${focusCls}"${focusAttr} ${shouldOpen ? 'open' : ''}><summary><span class="ts-j-punc">{</span> <span class="ts-j-meta">${esc(previewKeys)}</span> <span class="ts-j-punc">}</span></summary><div class="ts-j-kids">${rowsHtml}</div></details>`;
  }
  return esc(String(value));
}

// Render annotated readable content: detects XML sections (<identity>, <system-reminder>,
// <project_memory>, etc.) or JSON tool schemas and formats them with crisp structural clarity
// while keeping every word verbatim!
function renderAnnotatedReadableHtml(sec, fullText, query) {
  const txt = String(fullText == null ? '' : fullText);
  if (!txt.trim()) {
    if (Array.isArray(sec.children) && sec.children.length) {
      const maxTok = Math.max(...sec.children.map(c => Number(c.tokens || 0)), 1);
      return `
        <div class="ts-group-overview">
          <div class="ts-subhdr">Contains ${sec.children.length} sub-section${sec.children.length === 1 ? '' : 's'} · click to inspect or zoom</div>
          <div class="ts-mini-list">
            ${sec.children.map(ch => {
              const pct = Math.max(2, Math.round((Number(ch.tokens || 0) / maxTok) * 100));
              return `
                <button type="button" class="ts-mini-row" data-ts-select="${esc(ch.id)}">
                  <span class="ts-kind-tag ts-k-${esc(ch.kind)}">${esc(kindShort(ch.kind))}</span>
                  <span class="ts-mini-lbl">${highlightEsc(ch.label, query)}</span>
                  <span class="ts-mini-bar-wrap"><span class="ts-mini-bar ts-k-${esc(ch.kind)}" style="width:${pct}%"></span></span>
                  <span class="ts-mini-tok">${esc(fmtTokMark(ch.tokens, ch.tokensExact))}</span>
                </button>
              `;
            }).join('')}
          </div>
        </div>
      `;
    }
    return `<div class="ts-empty">Empty section.</div>`;
  }

  // Tool declaration JSON -> render friendly schema header + parameters table + raw JSON
  if (sec.kind === 'tool_def') {
    try {
      const obj = JSON.parse(txt);
      const fn = obj.function || obj;
      const schema = fn.input_schema || fn.parameters || fn.parametersJsonSchema || {};
      const props = schema && schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
      const reqSet = new Set(Array.isArray(schema.required) ? schema.required : []);
      return `
        <div class="ts-tool-card">
          <div class="ts-tool-name">${esc(fn.name || sec.label)}</div>
          ${fn.description ? `<pre class="ts-tool-desc">${highlightEsc(fn.description, query)}</pre>` : ''}
          ${props ? `
            <div class="ts-subhdr">Parameters (${Object.keys(props).length})</div>
            <table class="ts-param-table">
              <thead><tr><th>Name</th><th>Type</th><th>Description</th></tr></thead>
              <tbody>
                ${Object.entries(props).map(([k, v]) => `
                  <tr>
                    <td><code>${esc(k)}</code>${reqSet.has(k) ? ' <span class="ts-req">*</span>' : ''}</td>
                    <td><code>${esc(Array.isArray(v?.type) ? v.type.join('|') : (v?.type || (v?.enum ? 'enum' : 'any')))}</code></td>
                    <td>${highlightEsc(v?.description || (v?.enum ? `enum: ${v.enum.join(', ')}` : ''), query)}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          ` : ''}
          <details class="ts-raw-schema"><summary>Full JSON schema (${numFmt(txt.length)} chars)</summary><pre class="ts-pre">${highlightEsc(txt, query)}</pre></details>
        </div>
      `;
    } catch {}
  }

  // Detect XML block structure inside prompts (e.g. <system-reminder>, <project_memory>, <USER_REQUEST>)
  const xmlBlocks = [];
  const xmlRe = /<([a-zA-Z][\w:-]{1,40})([^>]*)>([\s\S]*?)<\/\1>/g;
  let lastIdx = 0;
  let m;
  while ((m = xmlRe.exec(txt)) !== null && xmlBlocks.length < 30) {
    if (m[0].length < 32) continue;
    if (m.index > lastIdx) {
      const before = txt.slice(lastIdx, m.index).trim();
      if (before) xmlBlocks.push({ tag: null, body: before });
    }
    xmlBlocks.push({ tag: m[1], attrs: (m[2] || '').trim(), body: m[3] });
    lastIdx = m.index + m[0].length;
  }
  if (xmlBlocks.length >= 2) {
    if (lastIdx < txt.length) {
      const rest = txt.slice(lastIdx).trim();
      if (rest) xmlBlocks.push({ tag: null, body: rest });
    }
    return `
      <div class="ts-xml-blocks">
        ${xmlBlocks.map((b, i) => {
          if (!b.tag) return `<pre class="ts-pre ts-xml-plain">${highlightEsc(b.body, query)}</pre>`;
          return `
            <details class="ts-xml-box" ${i < 3 ? 'open' : ''}>
              <summary>
                <span class="ts-xml-tag">&lt;${esc(b.tag)}${b.attrs ? ' ' + esc(b.attrs.slice(0, 60)) : ''}&gt;</span>
                <span class="ts-xml-sz">${numFmt(b.body.length)} chars · ~${fmtTokens(Math.ceil(b.body.length / 4), true)}</span>
              </summary>
              <pre class="ts-pre">${highlightEsc(b.body, query)}</pre>
            </details>
          `;
        }).join('')}
      </div>
    `;
  }

  return `<pre class="ts-pre">${highlightEsc(txt, query)}</pre>`;
}

// Render the linear "Model Reading Order" — every token from start to end with
// explicit role/section/cache-breakpoint dividers!
function renderLinearModelOrderHtml(wire, query) {
  const p = wire && wire.payload;
  if (!p || typeof p !== 'object') return `<div class="ts-empty">No wire payload available.</div>`;
  const blocks = [];

  // 1. System / instructions
  const sysVal = p.system !== undefined ? p.system
    : p.instructions !== undefined ? p.instructions
    : p.systemInstruction !== undefined ? p.systemInstruction
    : p.system_prompt !== undefined ? p.system_prompt
    : null;
  if (sysVal !== null && sysVal !== undefined) {
    if (Array.isArray(sysVal)) {
      sysVal.forEach((sb, i) => {
        const txt = typeof sb === 'string' ? sb : String(sb.text || JSON.stringify(sb, null, 2));
        const bp = sb && sb.cache_control ? `⚡ cache_control (${sb.cache_control.ttl || sb.cache_control.type || 'ephemeral'})` : '';
        blocks.push({ kind: 'system', header: `SYSTEM [${i}]`, meta: `${numFmt(txt.length)} chars${bp ? ' · ' + bp : ''}`, text: txt, open: i === 0 && txt.length < 4000 });
      });
    } else if (typeof sysVal === 'string') {
      blocks.push({ kind: 'system', header: 'SYSTEM / INSTRUCTIONS', meta: `${numFmt(sysVal.length)} chars`, text: sysVal, open: sysVal.length < 4000 });
    } else if (sysVal.parts && Array.isArray(sysVal.parts)) {
      const txt = sysVal.parts.map(x => x.text || '').join('\n\n');
      blocks.push({ kind: 'system', header: 'SYSTEM INSTRUCTION', meta: `${numFmt(txt.length)} chars`, text: txt, open: txt.length < 4000 });
    }
  }

  // 2. Tools
  if (Array.isArray(p.tools) && p.tools.length) {
    const flat = [];
    for (const t of p.tools) {
      if (t && Array.isArray(t.functionDeclarations)) flat.push(...t.functionDeclarations);
      else flat.push(t);
    }
    const txt = JSON.stringify(p.tools, null, 2);
    blocks.push({
      kind: 'tool_def',
      header: `TOOLS (${flat.length} declarations)`,
      meta: `${numFmt(txt.length)} chars · ${flat.map(t => (t && (t.name || (t.function && t.function.name))) || String(t)).slice(0, 8).join(', ')}`,
      text: txt,
      open: false,
    });
  }

  // 3. Messages / input / contents
  const msgs = Array.isArray(p.messages) ? p.messages
    : Array.isArray(p.input) ? p.input
    : Array.isArray(p.contents) ? p.contents
    : [];
  msgs.forEach((m, idx) => {
    const role = String((m && (m.role || m.type)) || 'msg').toUpperCase();
    const parts = Array.isArray(m && m.content) ? m.content
      : Array.isArray(m && m.parts) ? m.parts
      : null;
    if (parts) {
      parts.forEach((part, pi) => {
        const bp = part && part.cache_control ? `⚡ cache_control (${part.cache_control.ttl || part.cache_control.type || 'ephemeral'})` : '';
        let kind = role === 'ASSISTANT' || role === 'MODEL' ? 'assistant' : role === 'SYSTEM' || role === 'DEVELOPER' ? 'injection' : 'user';
        let sub = part && part.type ? part.type : (part && part.thought ? 'thought' : part && part.functionCall ? 'functionCall' : part && part.functionResponse ? 'functionResponse' : 'part');
        let txt = '';
        if (part && (part.type === 'thinking' || part.thought)) {
          kind = 'thinking';
          txt = part.thinking || part.text || '';
        } else if (part && (part.type === 'tool_use' || part.functionCall)) {
          kind = 'tool_call';
          const fc = part.functionCall || part;
          sub = `tool_call: ${fc.name || ''}`;
          txt = JSON.stringify(fc.input ?? fc.args ?? fc, null, 2);
        } else if (part && (part.type === 'tool_result' || part.functionResponse)) {
          kind = 'tool_result';
          const fr = part.functionResponse || part;
          sub = fr.name ? `tool_result: ${fr.name}` : 'tool_result';
          txt = typeof fr.content === 'string' ? fr.content : (fr.response ? JSON.stringify(fr.response, null, 2) : JSON.stringify(fr.content ?? fr, null, 2));
        } else if (typeof part === 'string') {
          txt = part;
        } else if (part && typeof part.text === 'string') {
          txt = part.text;
          if (txt.includes('<system-reminder>') || txt.includes('<SYSTEM_MESSAGE>')) kind = 'injection';
        } else {
          txt = JSON.stringify(part, null, 2);
        }
        blocks.push({
          kind,
          header: `MSG #${idx} · ${role} · ${sub}`,
          meta: `${numFmt(txt.length)} chars${bp ? ' · ' + bp : ''}`,
          text: txt,
          open: idx >= msgs.length - 3 && txt.length < 8000,
        });
      });
    } else {
      const txt = typeof (m && m.content) === 'string'
        ? m.content
        : typeof (m && m.text) === 'string'
          ? m.text
          : JSON.stringify(m, null, 2);
      const kind = role === 'ASSISTANT' || role === 'MODEL' ? 'assistant'
        : role === 'SYSTEM' || role === 'DEVELOPER' ? 'injection'
        : role.includes('TOOL') ? 'tool_result'
        : role === 'REASONING' ? 'thinking'
        : 'user';
      blocks.push({
        kind,
        header: `MSG #${idx} · ${role}`,
        meta: `${numFmt(txt.length)} chars`,
        text: txt,
        open: idx >= msgs.length - 3 && txt.length < 8000,
      });
    }
  });

  return `
    <div class="ts-linear-list">
      ${blocks.map((b, i) => `
        <details class="ts-linear-block ts-k-border-${esc(b.kind)}" data-ts-linear="${i}" ${b.open ? 'open' : ''}>
          <summary>
            <span class="ts-kind-tag ts-k-${esc(b.kind)}">${esc(kindShort(b.kind))}</span>
            <span class="ts-linear-hdr">${esc(b.header)}</span>
            <span class="ts-linear-meta">${esc(b.meta)}</span>
          </summary>
          <pre class="ts-pre">${highlightEsc(b.text, query)}</pre>
        </details>
      `).join('')}
    </div>
  `;
}

export class TraceStudioController {
  constructor(hostEl, { onToast = () => {}, onClose = () => {}, onModeChange = () => {} } = {}) {
    this.hostEl = hostEl;
    this.onToast = onToast;
    this.onClose = onClose;
    this.onModeChange = onModeChange;

    this.openState = false;
    this.dockMode = 'full'; // 'full' | 'split'
    this.convId = null;
    this.title = 'Conversation';

    this.trace = null;
    this.loading = false;
    this.error = null;

    this.selectedCallIdx = null;
    this.zoomSectionId = null;     // null = root; string = zoomed section id
    this.selectedSectionId = null;
    this.expandedIds = new Set(['group:messages']);

    this.searchQuery = '';
    this.kindFilter = 'all';       // 'all' | kind | 'new' | 'breakpoint'
    this.sortMode = 'wire';        // 'wire' | 'heavy'
    this.ribbonScale = 'used';     // 'used' | 'window'

    this.rightTab = 'section';     // 'section' | 'wire' | 'diff'
    this.sectionView = 'readable'; // 'readable' | 'raw' | 'slice'
    this.wireView = 'json';        // 'json' | 'raw-json' | 'http' | 'curl' | 'linear'
    this.wireScope = 'full';       // 'full' | 'slice'
    this.wireFormat = null;

    this.traceCache = new Map();   // callIdx -> trace response
    this.wireCache = new Map();    // `${callIdx}:${format}` -> wire response
    this.sectionCache = new Map(); // `${callIdx}:${sectionId}` -> full section response
    this.wireLoading = false;
    this.wireError = null;
    this.sectionLoading = false;
    this._reqSeq = 0;

    this._bindGlobalDelegation();
  }

  isOpen() {
    return this.openState;
  }

  getDockMode() {
    return this.dockMode;
  }

  async open({ convId, title = 'Conversation', initialTab = 'section', callIdx = null, mode = null } = {}) {
    if (!convId || !this.hostEl) return;
    const sameConv = this.convId === convId;
    this.convId = convId;
    this.title = title || 'Conversation';
    if (mode === 'full' || mode === 'split') this.dockMode = mode;
    if (['section', 'wire', 'diff'].includes(initialTab)) this.rightTab = initialTab;

    if (!sameConv) {
      this.traceCache.clear();
      this.wireCache.clear();
      this.sectionCache.clear();
      this.zoomSectionId = null;
      this.selectedSectionId = null;
      this.expandedIds = new Set(['group:messages']);
      this.searchQuery = '';
      this.kindFilter = 'all';
      this.wireFormat = null;
    }

    this.openState = true;
    this.hostEl.hidden = false;
    this.hostEl.tabIndex = -1;
    this.hostEl.classList.toggle('is-split', this.dockMode === 'split');
    this.hostEl.classList.toggle('is-full', this.dockMode === 'full');
    this.onModeChange(this.openState, this.dockMode);
    if (this.dockMode === 'full') {
      try { this.hostEl.focus({ preventScroll: true }); } catch {}
    }

    await this.loadCall(callIdx, { force: false });
  }

  close() {
    if (!this.openState) return;
    this.openState = false;
    if (this.hostEl) {
      this.hostEl.hidden = true;
      this.hostEl.classList.remove('is-split', 'is-full');
    }
    this.onModeChange(false, this.dockMode);
    this.onClose();
  }

  dispose() {
    if (this._onDocKeyDown) {
      document.removeEventListener('keydown', this._onDocKeyDown);
      this._onDocKeyDown = null;
    }
  }

  setDockMode(mode) {
    this.dockMode = mode === 'split' ? 'split' : 'full';
    if (this.hostEl) {
      this.hostEl.classList.toggle('is-split', this.dockMode === 'split');
      this.hostEl.classList.toggle('is-full', this.dockMode === 'full');
    }
    this.onModeChange(this.openState, this.dockMode);
    this.render();
  }

  async refresh() {
    this.traceCache.clear();
    this.wireCache.clear();
    this.sectionCache.clear();
    await this.loadCall(this.selectedCallIdx, { force: true });
  }

  async loadCall(callIdx = null, { force = false } = {}) {
    if (!this.convId) return;
    const cacheKey = callIdx == null ? '__latest__' : String(callIdx);
    if (!force && this.traceCache.has(cacheKey)) {
      this._applyTrace(this.traceCache.get(cacheKey));
      return;
    }
    const seq = ++this._reqSeq;
    this.loading = true;
    this.error = null;
    this.render();
    try {
      const qs = new URLSearchParams();
      if (callIdx != null) qs.set('call', String(callIdx));
      if (this.wireFormat) qs.set('format', this.wireFormat);
      const qStr = qs.toString() ? '?' + qs.toString() : '';
      const res = await api(`/api/v2/conversations/${encodeURIComponent(this.convId)}/trace${qStr}`);
      if (seq !== this._reqSeq || !this.openState) return;
      const tr = res && res.trace;
      if (!tr) throw new Error('Empty trace response.');
      this.traceCache.set(cacheKey, tr);
      if (tr.selectedCall && tr.selectedCall.idx != null) {
        this.traceCache.set(String(tr.selectedCall.idx), tr);
      }
      this.loading = false;
      this._applyTrace(tr);
    } catch (e) {
      if (seq !== this._reqSeq) return;
      this.loading = false;
      this.error = e.message || 'Could not load trace.';
      this.render();
    }
  }

  _applyTrace(tr) {
    this.trace = tr;
    const sc = tr.selectedCall || {};
    this.selectedCallIdx = sc.idx != null ? sc.idx : 0;
    const fmts = (tr.meta && tr.meta.wireFormats) || [];
    if (!this.wireFormat || !fmts.some(f => f.id === this.wireFormat)) {
      this.wireFormat = (fmts[0] && fmts[0].id) || 'native';
    }
    const sections = sc.sections || [];
    if (this.zoomSectionId && !findSectionInTree(sections, this.zoomSectionId)) {
      this.zoomSectionId = null;
    }
    if (!this.selectedSectionId || !findSectionInTree(sections, this.selectedSectionId)) {
      this.selectedSectionId = (sections[0] && sections[0].id) || null;
    }
    this.render();
    if (this.rightTab === 'wire') {
      this._ensureWireLoaded();
    } else if (this.rightTab === 'section') {
      this._maybeFetchFullSection();
    }
  }

  async _ensureWireLoaded({ force = false } = {}) {
    if (!this.convId || !this.trace) return null;
    const idx = this.selectedCallIdx != null ? this.selectedCallIdx : 0;
    const fmt = this.wireFormat || 'native';
    const key = `${idx}:${fmt}`;
    if (!force && this.wireCache.has(key)) return this.wireCache.get(key);
    this.wireLoading = true;
    this.wireError = null;
    this.render();
    try {
      const qs = new URLSearchParams({ call: String(idx), format: fmt });
      const res = await api(`/api/v2/conversations/${encodeURIComponent(this.convId)}/trace/wire?${qs.toString()}`);
      const wire = res && res.wire;
      if (wire) this.wireCache.set(key, wire);
      this.wireLoading = false;
      this.render();
      this._scrollWireFocus();
      return wire;
    } catch (e) {
      this.wireLoading = false;
      this.wireError = e.message || 'Could not load exact wire payload.';
      this.render();
      return null;
    }
  }

  async _maybeFetchFullSection() {
    if (!this.convId || !this.trace || !this.selectedSectionId) return null;
    const sc = this.trace.selectedCall || {};
    const sec = findSectionInTree(sc.sections || [], this.selectedSectionId);
    if (!sec || (!sec.truncated && this.sectionView !== 'slice')) return null;
    const idx = this.selectedCallIdx != null ? this.selectedCallIdx : 0;
    const key = `${idx}:${this.wireFormat || 'native'}:${sec.id}`;
    if (this.sectionCache.has(key)) return this.sectionCache.get(key);
    this.sectionLoading = true;
    this.render();
    try {
      const qs = new URLSearchParams({
        call: String(idx),
        format: this.wireFormat || 'native',
        section: sec.id,
      });
      const res = await api(`/api/v2/conversations/${encodeURIComponent(this.convId)}/trace/wire?${qs.toString()}`);
      if (res && res.wire) this.sectionCache.set(key, res.wire);
      this.sectionLoading = false;
      this.render();
      return res && res.wire;
    } catch {
      this.sectionLoading = false;
      this.render();
      return null;
    }
  }

  _scrollWireFocus() {
    requestAnimationFrame(() => {
      const el = this.hostEl && this.hostEl.querySelector('[data-ts-wire-focus="1"]');
      if (el) {
        try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch {}
      }
    });
  }

  _currentWire() {
    const idx = this.selectedCallIdx != null ? this.selectedCallIdx : 0;
    return this.wireCache.get(`${idx}:${this.wireFormat || 'native'}`) || null;
  }

  _currentFullSection(secId) {
    const idx = this.selectedCallIdx != null ? this.selectedCallIdx : 0;
    return this.sectionCache.get(`${idx}:${this.wireFormat || 'native'}:${secId}`) || null;
  }

  _selectSection(id, { zoomIfGroup = false } = {}) {
    if (!this.trace || !id) return;
    const sections = (this.trace.selectedCall && this.trace.selectedCall.sections) || [];
    const sec = findSectionInTree(sections, id);
    if (!sec) return;
    this.selectedSectionId = id;
    if (zoomIfGroup && Array.isArray(sec.children) && sec.children.length) {
      this.zoomSectionId = id;
      this.expandedIds.add(id);
    }
    this.render();
    if (this.rightTab === 'section') {
      this._maybeFetchFullSection();
    } else if (this.rightTab === 'wire') {
      this._scrollWireFocus();
    }
  }

  _zoomTo(sectionId) {
    this.zoomSectionId = sectionId || null;
    if (sectionId) {
      this.selectedSectionId = sectionId;
      this.expandedIds.add(sectionId);
    }
    this.render();
    if (this.rightTab === 'section') this._maybeFetchFullSection();
  }

  _stepCall(delta) {
    const count = (this.trace && this.trace.meta && this.trace.meta.callCount) || 0;
    if (count <= 1) return;
    const next = Math.max(0, Math.min(count - 1, (this.selectedCallIdx || 0) + delta));
    if (next !== this.selectedCallIdx) this.loadCall(next);
  }

  _bindGlobalDelegation() {
    if (!this.hostEl) return;

    this.hostEl.addEventListener('input', e => {
      const search = e.target.closest('[data-ts-search]');
      if (search) {
        this.searchQuery = search.value;
        this.render({ preserveSearchFocus: true });
      }
    });

    this._onDocKeyDown = e => {
      if (!this.openState || !this.hostEl || this.hostEl.hidden) return;
      const inside = this.hostEl.contains(e.target);
      // In split mode, only capture Trace Studio shortcuts when focus is inside Trace Studio
      // so typing or navigating in the live chat composer beside it is never hijacked.
      if (this.dockMode === 'split' && !inside) return;
      const tag = e.target && e.target.tagName;
      const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable);
      if (e.key === 'Escape') {
        if (inInput && inside && this.searchQuery) {
          this.searchQuery = '';
          this.render();
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (this.dockMode === 'full' || inside) {
          this.close();
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      if (inInput || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === '/') {
        e.preventDefault();
        const inp = this.hostEl.querySelector('[data-ts-search]');
        if (inp) inp.focus();
      } else if (e.key === '[' || e.key === 'ArrowLeft') {
        e.preventDefault();
        this._stepCall(-1);
      } else if (e.key === ']' || e.key === 'ArrowRight') {
        e.preventDefault();
        this._stepCall(1);
      } else if (e.key === 'Backspace' && this.zoomSectionId) {
        e.preventDefault();
        const trail = findPathToSection((this.trace && this.trace.selectedCall && this.trace.selectedCall.sections) || [], this.zoomSectionId) || [];
        const parent = trail.length >= 2 ? trail[trail.length - 2].id : null;
        this._zoomTo(parent);
      }
    };
    document.addEventListener('keydown', this._onDocKeyDown);

    this.hostEl.addEventListener('click', async e => {
      const el = e.target.closest('[data-ts-act], [data-ts-call], [data-ts-zoom], [data-ts-select], [data-ts-toggle], [data-ts-tab], [data-ts-sec-view], [data-ts-wire-view], [data-ts-wire-scope], [data-ts-wire-fmt], [data-ts-filter], [data-ts-sort], [data-ts-scale], [data-ts-jump-wire]');
      if (!el) return;

      if (el.dataset.tsAct) {
        const act = el.dataset.tsAct;
        if (act === 'close') return this.close();
        if (act === 'refresh') return this.refresh();
        if (act === 'toggle-dock') return this.setDockMode(this.dockMode === 'full' ? 'split' : 'full');
        if (act === 'prev-call') return this._stepCall(-1);
        if (act === 'next-call') return this._stepCall(1);
        if (act === 'open-wire-tab') {
          this.rightTab = 'wire';
          this.render();
          await this._ensureWireLoaded();
          return;
        }
        if (act === 'expand-all') {
          const addAll = arr => {
            for (const s of arr || []) {
              if (s.children && s.children.length) {
                this.expandedIds.add(s.id);
                addAll(s.children);
              }
            }
          };
          addAll(this.trace && this.trace.selectedCall && this.trace.selectedCall.sections);
          this.render();
          return;
        }
        if (act === 'collapse-all') {
          this.expandedIds.clear();
          this.render();
          return;
        }
        if (act === 'copy-section') {
          const sec = findSectionInTree((this.trace && this.trace.selectedCall && this.trace.selectedCall.sections) || [], this.selectedSectionId);
          if (!sec) return;
          let txt = sec.content || '';
          if (sec.truncated) {
            const full = await this._maybeFetchFullSection();
            if (full && typeof full.text === 'string') txt = full.text;
          } else {
            const cached = this._currentFullSection(sec.id);
            if (cached && typeof cached.text === 'string') txt = cached.text;
          }
          await navigator.clipboard?.writeText(txt).catch(() => {});
          this.onToast(`Copied ${numFmt(txt.length)} chars verbatim.`);
          return;
        }
        if (act === 'copy-wire-json') {
          const wire = await this._ensureWireLoaded();
          if (!wire) return;
          const out = JSON.stringify(wire.payload, null, 2);
          await navigator.clipboard?.writeText(out).catch(() => {});
          this.onToast(`Copied exact wire JSON (${fmtBytes(out.length)}).`);
          return;
        }
        if (act === 'copy-wire-http') {
          const wire = await this._ensureWireLoaded();
          if (!wire) return;
          await navigator.clipboard?.writeText(wire.httpRaw || '').catch(() => {});
          this.onToast('Copied exact HTTP request.');
          return;
        }
        if (act === 'copy-wire-curl') {
          const wire = await this._ensureWireLoaded();
          if (!wire) return;
          await navigator.clipboard?.writeText(wire.curl || '').catch(() => {});
          this.onToast('Copied curl command (with $API_KEY placeholder).');
          return;
        }
        if (act === 'download-wire-json') {
          const wire = await this._ensureWireLoaded();
          if (!wire) return;
          const blob = new Blob([JSON.stringify(wire.payload, null, 2)], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = wire.filename || 'api-request.json';
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          this.onToast(`Downloaded ${a.download}`);
          return;
        }
        return;
      }

      if (el.dataset.tsCall !== undefined) {
        const idx = Number(el.dataset.tsCall);
        if (Number.isFinite(idx)) this.loadCall(idx);
        return;
      }

      if (el.dataset.tsToggle) {
        e.stopPropagation();
        const id = el.dataset.tsToggle;
        if (this.expandedIds.has(id)) this.expandedIds.delete(id);
        else this.expandedIds.add(id);
        this.render();
        return;
      }

      if (el.dataset.tsZoom !== undefined) {
        e.stopPropagation();
        const id = el.dataset.tsZoom || null;
        this._zoomTo(id);
        return;
      }

      if (el.dataset.tsSelect) {
        const id = el.dataset.tsSelect;
        const zoomIfGroup = el.dataset.tsZoomClick === '1';
        if (el.dataset.tsTab && ['section', 'wire', 'diff'].includes(el.dataset.tsTab)) {
          this.rightTab = el.dataset.tsTab;
        }
        this._selectSection(id, { zoomIfGroup });
        return;
      }

      if (el.dataset.tsTab) {
        this.rightTab = el.dataset.tsTab;
        this.render();
        if (this.rightTab === 'wire') await this._ensureWireLoaded();
        else if (this.rightTab === 'section') await this._maybeFetchFullSection();
        return;
      }

      if (el.dataset.tsSecView) {
        this.sectionView = el.dataset.tsSecView;
        this.render();
        await this._maybeFetchFullSection();
        return;
      }

      if (el.dataset.tsWireView) {
        this.wireView = el.dataset.tsWireView;
        this.render();
        if (this.wireView === 'json') this._scrollWireFocus();
        return;
      }

      if (el.dataset.tsWireScope) {
        this.wireScope = el.dataset.tsWireScope;
        this.render();
        return;
      }

      if (el.dataset.tsWireFmt) {
        const nextFmt = el.dataset.tsWireFmt;
        if (nextFmt && nextFmt !== this.wireFormat) {
          this.wireFormat = nextFmt;
          this.traceCache.clear();
          await this.loadCall(this.selectedCallIdx, { force: true });
          await this._ensureWireLoaded({ force: true });
        }
        return;
      }

      if (el.dataset.tsFilter) {
        const f = el.dataset.tsFilter;
        this.kindFilter = this.kindFilter === f && f !== 'all' ? 'all' : f;
        this.render();
        return;
      }

      if (el.dataset.tsSort) {
        this.sortMode = el.dataset.tsSort;
        this.render();
        return;
      }

      if (el.dataset.tsScale) {
        this.ribbonScale = el.dataset.tsScale;
        this.render();
        return;
      }

      if (el.dataset.tsJumpWire) {
        this.selectedSectionId = el.dataset.tsJumpWire;
        this.rightTab = 'wire';
        this.wireView = 'json';
        this.render();
        await this._ensureWireLoaded();
        this._scrollWireFocus();
      }
    });
  }

  _renderScrubber(tr) {
    const calls = Array.isArray(tr.calls) ? tr.calls : [];
    const sc = tr.selectedCall || {};
    const meta = tr.meta || {};
    const win = Number(sc.contextWindow || meta.contextWindow || 0);
    const ctx = Number(sc.contextTokens || 0);
    const pct = win > 0 && ctx > 0 ? Math.min(100, Math.round((ctx / win) * 100)) : null;
    const bd = sc.breakdown || {};
    const warn = pct != null && pct >= 80;
    const diff = sc.diffFromPrev;
    const deltaStr = diff && diff.deltaTokens != null ? fmtDelta(diff.deltaTokens, false) : '';
    const cacheAlert = diff && (diff.changedSystem || diff.changedTools)
      ? `<span class="ts-pill is-warn">⚠ prefix changed</span>`
      : diff && diff.compacted
        ? `<span class="ts-pill is-ok">▤ compacted</span>`
        : '';

    const maxTok = Math.max(...calls.map(c => Number(c.contextTokens || (c.compaction && c.compaction.beforeTokens) || 0)), 1);
    const barsHtml = calls.map(c => {
      if (c.kind === 'compaction') {
        const cp = c.compaction || {};
        const tip = `Compaction: ${fmtTokens(cp.beforeTokens)} → ${fmtTokens(cp.afterTokens)}`;
        return `<div class="ts-sc-compact" title="${esc(tip)}"><span>▤</span></div>`;
      }
      const isSel = c.idx === sc.idx;
      const totH = Math.max(8, Math.round((Number(c.contextTokens || 0) / maxTok) * 100));
      const cachedRatio = c.contextTokens > 0 ? Math.min(1, Number(c.cacheRead || 0) / c.contextTokens) : 0;
      const cachedH = Math.round(totH * cachedRatio);
      const freshH = Math.max(0, totH - cachedH);
      const tip = `Call #${c.seq} · ${fmtTokens(c.contextTokens, true)}${c.delta ? ' (' + fmtDelta(c.delta, false) + ')' : ''}${c.cacheHitPct ? ' · ' + c.cacheHitPct + '% cached' : ''} · ${c.label || ''}`;
      return `
        <button type="button" class="ts-sc-bar${isSel ? ' is-active' : ''}" data-ts-call="${c.idx}" title="${esc(tip)}" aria-label="${esc(tip)}" aria-pressed="${isSel}">
          <span class="ts-sc-col">
            ${freshH > 0 ? `<span class="ts-sc-fresh" style="height:${freshH}%"></span>` : ''}
            ${cachedH > 0 ? `<span class="ts-sc-cached" style="height:${cachedH}%"></span>` : ''}
          </span>
        </button>
      `;
    }).join('');

    return `
      <div class="ts-scrubber">
        <div class="ts-scrubber-stats">
          <div class="ts-call-nav">
            <button type="button" class="ts-mini-btn" data-ts-act="prev-call" ${sc.idx <= 0 ? 'disabled' : ''} title="Previous API call ([)">‹</button>
            <span class="ts-call-label">Call <strong>${sc.seq || 1}</strong> / ${meta.callCount || 1}</span>
            <button type="button" class="ts-mini-btn" data-ts-act="next-call" ${sc.idx >= (meta.callCount || 1) - 1 ? 'disabled' : ''} title="Next API call (])">›</button>
          </div>
          <div class="ts-ctx-hero${warn ? ' is-warn' : ''}">
            <span class="ts-ctx-big">${ctx > 0 ? fmtTokens(ctx, true) : '0'}${win > 0 ? `<span class="ts-ctx-win"> / ${fmtTokens(win, true)}</span>` : ' tok'}</span>
            ${pct != null ? `<span class="ts-pill${warn ? ' is-warn' : ''}">${pct}%</span>` : ''}
            ${deltaStr ? `<span class="ts-pill${diff.deltaTokens > 15000 ? ' is-warn' : diff.deltaTokens < 0 ? ' is-ok' : ''}">${esc(deltaStr)}</span>` : ''}
            ${bd.cacheHitPct > 0 ? `<span class="ts-pill" title="Cached input prefix: ${numFmt(bd.cacheRead)} tokens">⚡ ${bd.cacheHitPct}% cached</span>` : ''}
            ${meta.costUsd > 0 ? `<span class="ts-pill">$${meta.costUsd >= 0.1 ? meta.costUsd.toFixed(2) : meta.costUsd.toFixed(4)}</span>` : ''}
            ${cacheAlert}
          </div>
        </div>
        ${calls.length > 1 ? `<div class="ts-scrubber-bars" role="group" aria-label="API calls over time">${barsHtml}</div>` : ''}
      </div>
    `;
  }

  _renderRibbon(tr) {
    const sc = tr.selectedCall || {};
    const rootSections = sc.sections || [];
    const trail = this.zoomSectionId ? (findPathToSection(rootSections, this.zoomSectionId) || []) : [];
    const zoomNode = trail.length ? trail[trail.length - 1] : null;
    const scopeItems = zoomNode && Array.isArray(zoomNode.children) && zoomNode.children.length
      ? zoomNode.children
      : rootSections;
    const scopeTokens = scopeItems.reduce((s, x) => s + Number(x.tokens || 0), 0) || 1;
    const winTokens = Number(sc.contextWindow || (tr.meta && tr.meta.contextWindow) || 0);
    const useWindowScale = !zoomNode && this.ribbonScale === 'window' && winTokens > scopeTokens;
    const denom = useWindowScale ? winTokens : scopeTokens;

    const crumbsHtml = `
      <nav class="ts-crumbs" aria-label="Trace zoom path">
        <button type="button" class="ts-crumb${!zoomNode ? ' is-cur' : ''}" data-ts-zoom="">All Trace (${fmtTokens(sc.contextTokens || scopeTokens, true)})</button>
        ${trail.map((node, idx) => `
          <span class="ts-crumb-sep" aria-hidden="true">›</span>
          <button type="button" class="ts-crumb${idx === trail.length - 1 ? ' is-cur' : ''}" data-ts-zoom="${esc(node.id)}">${esc(node.label)} (${fmtTokMark(node.tokens, node.tokensExact)})</button>
        `).join('')}
      </nav>
    `;

    const segsHtml = scopeItems.map(item => {
      const tok = Number(item.tokens || 0);
      const pct = (tok / denom) * 100;
      const pctOfScope = Math.round((tok / scopeTokens) * 100);
      const hasKids = Array.isArray(item.children) && item.children.length > 0;
      const isSel = item.id === this.selectedSectionId;
      const tip = `${item.label} · ${fmtTokMark(tok, item.tokensExact)} (${pctOfScope}%)${item.addedInCall ? ' · +new in call' : ''}${hasKids ? ' · click to zoom in' : ''}`;
      return `
        <button type="button"
                class="ts-seg ts-k-${esc(item.kind)}${isSel ? ' is-sel' : ''}${item.addedInCall ? ' is-new' : ''}"
                style="flex:${Math.max(tok, denom * 0.006)} 1 0%"
                data-ts-select="${esc(item.id)}"
                data-ts-zoom-click="${hasKids ? '1' : '0'}"
                title="${esc(tip)}">
          ${pct >= 7 ? `<span class="ts-seg-lbl">${esc(item.label)}</span>` : pct >= 3.5 ? `<span class="ts-seg-lbl">${esc(kindShort(item.kind))}</span>` : ''}
          ${pct >= 11 ? `<span class="ts-seg-tok">${esc(fmtTokMark(tok, item.tokensExact))}</span>` : ''}
        </button>
      `;
    }).join('');

    const headroomHtml = useWindowScale
      ? `<div class="ts-seg ts-seg-free" style="flex:${Math.max(0, winTokens - scopeTokens)} 1 0%" title="Free context headroom: ${numFmt(winTokens - scopeTokens)} tokens"><span class="ts-seg-lbl">free ${fmtTokens(winTokens - scopeTokens, true)}</span></div>`
      : '';

    const cb = sc.cacheBoundary || {};
    const showCacheTrack = !zoomNode && (cb.cachedTokens > 0 || (cb.breakpoints && cb.breakpoints.length > 0));
    const cacheTotal = (cb.cachedTokens || 0) + (cb.cacheWriteTokens || 0) + (cb.uncachedTokens || 0) || 1;
    const cachedPct = Math.round(((cb.cachedTokens || 0) / cacheTotal) * 100);
    const writePct = Math.round(((cb.cacheWriteTokens || 0) / cacheTotal) * 100);
    const cacheBarHtml = showCacheTrack ? `
      <div class="ts-cache-track">
        <div class="ts-cache-bar" title="Cache prefix: ${numFmt(cb.cachedTokens)} read (${cachedPct}%), ${numFmt(cb.cacheWriteTokens)} write, ${numFmt(cb.uncachedTokens)} uncached">
          ${cachedPct > 0 ? `<span class="ts-cb-read" style="width:${cachedPct}%"></span>` : ''}
          ${writePct > 0 ? `<span class="ts-cb-write" style="width:${writePct}%"></span>` : ''}
        </div>
        <div class="ts-cache-meta">
          <span>⚡ Cached prefix: <strong>${fmtTokens(cb.cachedTokens, true)}</strong> (${cachedPct}%)</span>
          ${cb.cacheWriteTokens > 0 ? `<span>✎ Cache write: <strong>${fmtTokens(cb.cacheWriteTokens, true)}</strong></span>` : ''}
          <span>✦ New input: <strong>${fmtTokens(cb.uncachedTokens, true)}</strong></span>
          ${(cb.breakpoints || []).map(bp => `<button type="button" class="ts-bp-chip" data-ts-select="${esc(bp.sectionId)}" title="Cache breakpoint at ${esc(bp.label)}">⚡ ${esc(bp.label)}${bp.ttl ? ' · ' + esc(bp.ttl) : ''}</button>`).join('')}
        </div>
      </div>
    ` : '';

    const cats = sc.categoryTotals || [];
    const legendHtml = cats.length ? `
      <div class="ts-legend" role="group" aria-label="Filter by trace category">
        ${cats.map(c => {
          const on = this.kindFilter === c.kind;
          return `
            <button type="button" class="ts-leg-chip${on ? ' is-active' : ''}" data-ts-filter="${esc(c.kind)}" title="Filter outline to ${esc(c.label)}">
              <span class="ts-leg-swatch ts-k-${esc(c.kind)}" aria-hidden="true"></span>
              <span>${esc(c.label)}</span>
              <strong>${esc(fmtTokMark(c.tokens, c.exact))}</strong>
            </button>
          `;
        }).join('')}
      </div>
    ` : '';

    return `
      <div class="ts-ribbon-wrap">
        <div class="ts-ribbon-hdr">
          ${crumbsHtml}
          ${!zoomNode && winTokens > 0 ? `
            <div class="ts-seg-switch" role="group" aria-label="Ribbon scale">
              <button type="button" class="${this.ribbonScale === 'used' ? 'active' : ''}" data-ts-scale="used" title="Scale segments to 100% of used context">Used</button>
              <button type="button" class="${this.ribbonScale === 'window' ? 'active' : ''}" data-ts-scale="window" title="Scale segments against full ${fmtTokens(winTokens, true)} window">Window</button>
            </div>
          ` : ''}
        </div>
        <div class="ts-ribbon" role="group" aria-label="Proportional trace sections">${segsHtml}${headroomHtml}</div>
        ${cacheBarHtml}
        ${legendHtml}
      </div>
    `;
  }

  _renderOutlinePane(tr) {
    const sc = tr.selectedCall || {};
    const rootSections = sc.sections || [];
    const zoomNode = this.zoomSectionId ? findSectionInTree(rootSections, this.zoomSectionId) : null;
    const baseList = zoomNode && Array.isArray(zoomNode.children) && zoomNode.children.length
      ? zoomNode.children
      : rootSections;
    const qLower = this.searchQuery.trim().toLowerCase();

    const matchesFilter = sec => {
      if (!sec) return false;
      if (qLower && !sectionMatchesQuery(sec, qLower)) return false;
      if (this.kindFilter === 'all') return true;
      if (this.kindFilter === 'new') {
        if (sec.addedInCall) return true;
        return Array.isArray(sec.children) && sec.children.some(matchesFilter);
      }
      if (this.kindFilter === 'breakpoint') {
        if (sec.cacheBreakpoint || sec.cacheState === 'breakpoint') return true;
        return Array.isArray(sec.children) && sec.children.some(matchesFilter);
      }
      if (sec.kind === this.kindFilter) return true;
      return Array.isArray(sec.children) && sec.children.some(matchesFilter);
    };

    const scopeMaxTok = Math.max(...baseList.map(x => Number(x.tokens || 0)), 1);

    // Flatten leaf items when sorting by Heaviest so the biggest consumers jump straight to the top!
    let rowsHtml = '';
    if (this.sortMode === 'heavy') {
      const flat = [];
      const walk = arr => {
        for (const s of arr || []) {
          if (!s) continue;
          if (Array.isArray(s.children) && s.children.length) walk(s.children);
          else if (matchesFilter(s)) flat.push(s);
        }
      };
      walk(baseList);
      flat.sort((a, b) => Number(b.tokens || 0) - Number(a.tokens || 0));
      const maxH = Math.max(...flat.map(x => Number(x.tokens || 0)), 1);
      rowsHtml = flat.map(s => this._renderOutlineRow(s, 0, maxH, false)).join('') || `<div class="ts-empty">No matching sections.</div>`;
    } else {
      const renderTree = (list, depth) => {
        const out = [];
        for (const s of list || []) {
          if (!matchesFilter(s)) continue;
          const hasKids = Array.isArray(s.children) && s.children.length > 0;
          const autoOpen = Boolean(qLower || this.kindFilter !== 'all');
          const isOpen = hasKids && (autoOpen || this.expandedIds.has(s.id));
          out.push(this._renderOutlineRow(s, depth, scopeMaxTok, isOpen));
          if (isOpen) out.push(renderTree(s.children, depth + 1));
        }
        return out.join('');
      };
      rowsHtml = renderTree(baseList, 0) || `<div class="ts-empty">No sections match your filter.</div>`;
    }

    const newCount = (() => {
      let n = 0;
      const walk = arr => {
        for (const s of arr || []) {
          if (Array.isArray(s.children) && s.children.length) walk(s.children);
          else if (s.addedInCall) n++;
        }
      };
      walk(baseList);
      return n;
    })();

    return `
      <aside class="ts-outline-pane" aria-label="Trace outline">
        <div class="ts-outline-bar">
          <div class="ts-seg-switch" role="group" aria-label="Sort order">
            <button type="button" class="${this.sortMode === 'wire' ? 'active' : ''}" data-ts-sort="wire">Wire order</button>
            <button type="button" class="${this.sortMode === 'heavy' ? 'active' : ''}" data-ts-sort="heavy">Heaviest</button>
          </div>
          <div class="ts-outline-filters">
            <button type="button" class="ts-chip-btn${this.kindFilter === 'all' ? ' active' : ''}" data-ts-filter="all">All</button>
            ${newCount > 0 ? `<button type="button" class="ts-chip-btn${this.kindFilter === 'new' ? ' active' : ''}" data-ts-filter="new">+New (${newCount})</button>` : ''}
            <button type="button" class="ts-chip-btn" data-ts-act="expand-all" title="Expand all groups">⊞</button>
            <button type="button" class="ts-chip-btn" data-ts-act="collapse-all" title="Collapse all groups">⊟</button>
          </div>
        </div>
        <div class="ts-tree">${rowsHtml}</div>
      </aside>
    `;
  }

  _renderOutlineRow(s, depth, maxTok, isOpen) {
    const hasKids = Array.isArray(s.children) && s.children.length > 0;
    const isSel = s.id === this.selectedSectionId;
    const barPct = Math.max(2, Math.min(100, Math.round((Number(s.tokens || 0) / maxTok) * 100)));
    const padLeft = 8 + Math.min(depth, 5) * 14;
    return `
      <div class="ts-row${isSel ? ' is-sel' : ''}${s.addedInCall ? ' is-new' : ''}" style="padding-left:${padLeft}px" data-ts-select="${esc(s.id)}">
        ${hasKids
          ? `<button type="button" class="ts-twisty" data-ts-toggle="${esc(s.id)}" aria-label="${isOpen ? 'Collapse' : 'Expand'}">${isOpen ? '▾' : '▸'}</button>`
          : `<span class="ts-twisty-sp" aria-hidden="true"></span>`}
        <span class="ts-kind-tag ts-k-${esc(s.kind)}">${esc(kindShort(s.kind))}</span>
        <div class="ts-row-main">
          <div class="ts-row-title">
            <span class="ts-row-lbl">${highlightEsc(s.label, this.searchQuery)}</span>
            ${s.addedInCall ? `<span class="ts-new-dot" title="Added in this API call">+new</span>` : ''}
            ${s.cacheBreakpoint || s.cacheState === 'breakpoint' ? `<span class="ts-bp-dot" title="Cache breakpoint">⚡</span>` : ''}
          </div>
          ${s.sublabel ? `<div class="ts-row-sub">${highlightEsc(s.sublabel, this.searchQuery)}</div>` : ''}
        </div>
        <div class="ts-row-right">
          <span class="ts-mini-bar-wrap"><span class="ts-mini-bar ts-k-${esc(s.kind)}" style="width:${barPct}%"></span></span>
          <span class="ts-row-tok">${esc(fmtTokMark(s.tokens, s.tokensExact))}</span>
          ${hasKids ? `<button type="button" class="ts-zoom-btn" data-ts-zoom="${esc(s.id)}" title="Zoom ribbon & outline into ${esc(s.label)}">↳</button>` : ''}
        </div>
      </div>
    `;
  }

  _renderSectionInspector(tr) {
    const sc = tr.selectedCall || {};
    const sec = findSectionInTree(sc.sections || [], this.selectedSectionId);
    if (!sec) return `<div class="ts-empty">Select any section in the ribbon or outline to zoom in.</div>`;

    const fullData = this._currentFullSection(sec.id);
    const text = fullData && typeof fullData.text === 'string' ? fullData.text : (sec.content || '');
    const isStillTrunc = Boolean(sec.truncated && !fullData);
    const totalCtx = Number(sc.contextTokens || 0) || 1;
    const sharePct = Math.min(100, Math.round((Number(sec.tokens || 0) / totalCtx) * 1000) / 10);
    const wirePathStr = formatWirePath(sec.wirePath);
    const lineCount = text ? text.split('\n').length : 0;
    const hasKids = Array.isArray(sec.children) && sec.children.length > 0;

    let bodyHtml = '';
    if (this.sectionLoading && isStillTrunc) {
      bodyHtml = `<div class="ts-loading">Loading full untruncated section…</div>`;
    } else if (this.sectionView === 'slice') {
      const sliceObj = fullData && fullData.wireSlice !== undefined ? fullData.wireSlice : null;
      if (sliceObj != null) {
        bodyHtml = `<div class="ts-json-tree">${renderJsonTreeHtml(sliceObj, { depth: 0, maxDepth: 4 })}</div>`;
      } else {
        bodyHtml = `<div class="ts-loading">Loading wire JSON slice…</div>`;
      }
    } else if (this.sectionView === 'raw') {
      bodyHtml = `<pre class="ts-pre ts-pre-raw">${highlightEsc(text, this.searchQuery)}</pre>`;
    } else {
      bodyHtml = renderAnnotatedReadableHtml(sec, text, this.searchQuery);
    }

    return `
      <div class="ts-sec-inspect">
        <div class="ts-sec-head">
          <div class="ts-sec-title-row">
            <span class="ts-kind-tag ts-k-${esc(sec.kind)}">${esc(kindShort(sec.kind))}</span>
            <h3>${esc(sec.label)}</h3>
            ${sec.addedInCall ? `<span class="ts-pill is-ok">+ Added in Call #${sc.seq}</span>` : ''}
            ${sec.cacheBreakpoint ? `<span class="ts-pill">⚡ cache breakpoint (${esc(sec.cacheBreakpoint.ttl || sec.cacheBreakpoint.type || 'ephemeral')})</span>` : ''}
          </div>
          <div class="ts-meta-grid">
            <div class="ts-meta-item"><span>Tokens</span><strong>${esc(fmtTokMark(sec.tokens, sec.tokensExact))} (${sharePct}%)</strong></div>
            <div class="ts-meta-item"><span>Size</span><strong>${numFmt(fullData ? fullData.chars : sec.chars)} chars · ${fmtBytes(fullData ? fullData.bytes : sec.bytes)}${lineCount ? ` · ${numFmt(lineCount)} lines` : ''}</strong></div>
            <div class="ts-meta-item"><span>Role</span><strong>${esc(sec.role || sec.kind)}</strong></div>
            ${wirePathStr ? `<div class="ts-meta-item"><span>Wire Path</span><code>${esc(wirePathStr)}</code></div>` : ''}
          </div>
          <div class="ts-sec-toolbar">
            <div class="ts-seg-switch">
              <button type="button" class="${this.sectionView === 'readable' ? 'active' : ''}" data-ts-sec-view="readable">Readable</button>
              <button type="button" class="${this.sectionView === 'raw' ? 'active' : ''}" data-ts-sec-view="raw">Verbatim raw</button>
              ${wirePathStr ? `<button type="button" class="${this.sectionView === 'slice' ? 'active' : ''}" data-ts-sec-view="slice">Wire JSON slice</button>` : ''}
            </div>
            <div class="ts-sec-acts">
              <button type="button" class="ts-act-btn" data-ts-act="copy-section">Copy verbatim</button>
              ${wirePathStr ? `<button type="button" class="ts-act-btn" data-ts-jump-wire="${esc(sec.id)}">Show in Provider Wire →</button>` : ''}
              ${hasKids ? `<button type="button" class="ts-act-btn" data-ts-zoom="${esc(sec.id)}">Zoom in ↳</button>` : ''}
            </div>
          </div>
        </div>
        <div class="ts-sec-body">${bodyHtml}</div>
      </div>
    `;
  }

  _renderWireInspector(tr) {
    const sc = tr.selectedCall || {};
    const wire = this._currentWire();
    const selSec = findSectionInTree(sc.sections || [], this.selectedSectionId);
    const focusPath = selSec && Array.isArray(selSec.wirePath) && selSec.wirePath.length ? selSec.wirePath : null;
    const fmts = (tr.meta && tr.meta.wireFormats) || [];

    if (this.wireLoading && !wire) {
      return `<div class="ts-loading">Building exact provider wire request…</div>`;
    }
    if (this.wireError && !wire) {
      return `<div class="ts-empty">${esc(this.wireError)}</div>`;
    }
    if (!wire) {
      return `<div class="ts-loading">Loading exact wire payload…</div>`;
    }

    const fid = wire.fidelity || tr.fidelity || {};
    const omissions = Array.isArray(fid.omissions) ? fid.omissions : [];
    const payloadObj = (this.wireScope === 'slice' && focusPath)
      ? getAtWirePath(wire.payload, focusPath)
      : wire.payload;
    const wireBytes = JSON.stringify(wire.payload || {}).length;

    let renderBody = '';
    if (this.wireView === 'json') {
      renderBody = `<div class="ts-json-tree">${renderJsonTreeHtml(payloadObj, {
        path: this.wireScope === 'slice' && focusPath ? focusPath : [],
        focusPath,
        depth: 0,
        maxDepth: 3,
      })}</div>`;
    } else if (this.wireView === 'raw-json') {
      const rawJson = JSON.stringify(payloadObj, null, 2);
      renderBody = `<pre class="ts-pre ts-pre-raw">${highlightEsc(rawJson, this.searchQuery)}</pre>`;
    } else if (this.wireView === 'http') {
      renderBody = `<pre class="ts-pre ts-pre-raw">${highlightEsc(wire.httpRaw || '', this.searchQuery)}</pre>`;
    } else if (this.wireView === 'curl') {
      renderBody = `
        <div class="ts-curl-wrap">
          <div class="ts-subhdr">Direct API replay command (uses env var placeholder — no secrets embedded)</div>
          <pre class="ts-pre ts-pre-raw">${esc(wire.curl || '')}</pre>
          ${wire.curlFileCmd && wire.curlFileCmd !== wire.curl ? `
            <div class="ts-subhdr">Or download <code>${esc(wire.filename)}</code> and send via file:</div>
            <pre class="ts-pre ts-pre-raw">${esc(wire.curlFileCmd)}</pre>
          ` : ''}
        </div>
      `;
    } else if (this.wireView === 'linear') {
      renderBody = renderLinearModelOrderHtml(wire, this.searchQuery);
    }

    const respHtml = wire.response ? `
      <details class="ts-resp-box">
        <summary>
          <span>Provider Response Telemetry</span>
          ${wire.response.status ? `<span class="ts-pill">HTTP ${wire.response.status}</span>` : ''}
          ${wire.response.stopReason ? `<span class="ts-pill">stop: ${esc(wire.response.stopReason)}</span>` : ''}
        </summary>
        <pre class="ts-pre">${esc(JSON.stringify(wire.response, null, 2))}</pre>
      </details>
    ` : '';

    return `
      <div class="ts-wire-inspect">
        <div class="ts-wire-banner ts-fid-${esc(fid.level || 'reconstructed')}">
          <div class="ts-wire-banner-top">
            <span class="ts-fid-badge">${esc(fid.badge || 'Wire Payload')}</span>
            <code class="ts-endpoint">${esc(wire.http.method || 'POST')} ${esc(wire.http.url || '')}</code>
            <span class="ts-wire-bytes">${fmtBytes(wireBytes)}</span>
          </div>
          <div class="ts-wire-explain">${esc(fid.explanation || fid.title || '')}</div>
          ${omissions.length ? `<div class="ts-wire-omissions"><strong>Honest omissions:</strong> ${omissions.map(o => esc(o)).join(' · ')}</div>` : ''}
          ${fmts.length > 1 ? `
            <div class="ts-fmt-row">
              <span>Wire format:</span>
              <div class="ts-seg-switch">
                ${fmts.map(f => `<button type="button" class="${this.wireFormat === f.id ? 'active' : ''}" data-ts-wire-fmt="${esc(f.id)}" title="${esc(f.description || '')}">${esc(f.label)}</button>`).join('')}
              </div>
            </div>
          ` : ''}
        </div>

        <div class="ts-wire-toolbar">
          <div class="ts-seg-switch" role="group" aria-label="Wire render mode">
            <button type="button" class="${this.wireView === 'json' ? 'active' : ''}" data-ts-wire-view="json">JSON Tree</button>
            <button type="button" class="${this.wireView === 'raw-json' ? 'active' : ''}" data-ts-wire-view="raw-json">Raw JSON</button>
            <button type="button" class="${this.wireView === 'http' ? 'active' : ''}" data-ts-wire-view="http">HTTP Request</button>
            <button type="button" class="${this.wireView === 'curl' ? 'active' : ''}" data-ts-wire-view="curl">curl Replay</button>
            <button type="button" class="${this.wireView === 'linear' ? 'active' : ''}" data-ts-wire-view="linear">Model Reading Order</button>
          </div>
          ${(this.wireView === 'json' || this.wireView === 'raw-json') && focusPath ? `
            <div class="ts-seg-switch">
              <button type="button" class="${this.wireScope === 'full' ? 'active' : ''}" data-ts-wire-scope="full">Full request</button>
              <button type="button" class="${this.wireScope === 'slice' ? 'active' : ''}" data-ts-wire-scope="slice">Focused: ${esc(formatWirePath(focusPath))}</button>
            </div>
          ` : ''}
          <div class="ts-sec-acts">
            <button type="button" class="ts-act-btn" data-ts-act="copy-wire-json">Copy exact JSON</button>
            ${this.wireView === 'http' ? `<button type="button" class="ts-act-btn" data-ts-act="copy-wire-http">Copy HTTP</button>` : ''}
            <button type="button" class="ts-act-btn" data-ts-act="copy-wire-curl">Copy curl</button>
            <button type="button" class="ts-act-btn" data-ts-act="download-wire-json">Download .json</button>
          </div>
        </div>

        <div class="ts-wire-body">${renderBody}${respHtml}</div>
      </div>
    `;
  }

  _renderDiffAndCacheTab(tr) {
    const sc = tr.selectedCall || {};
    const diff = sc.diffFromPrev;
    const bd = sc.breakdown || {};
    const compactions = Array.isArray(tr.compactions) ? tr.compactions : [];
    const manifest = tr.manifest;
    const attached = Array.isArray(tr.attachedParts) ? tr.attachedParts : [];
    const handoffs = Array.isArray(tr.handoffs) ? tr.handoffs : [];

    const diffHtml = diff ? `
      <section class="ts-card">
        <h3>Delta vs Call #${diff.prevIdx + 1}</h3>
        <div class="ts-meta-grid">
          <div class="ts-meta-item"><span>Context delta</span><strong>${diff.deltaTokens != null ? esc(fmtDelta(diff.deltaTokens, false)) : '—'}</strong></div>
          <div class="ts-meta-item"><span>Items added</span><strong>+${numFmt(diff.addedCount)}</strong></div>
          <div class="ts-meta-item"><span>Prefix stability</span><strong>${diff.changedSystem || diff.changedTools ? '⚠ System/Tools mutated' : diff.compacted ? '▤ Compacted reset' : '✓ Stable prefix'}</strong></div>
          <div class="ts-meta-item"><span>Cache status</span><strong>${esc(diff.cacheStatus)} (${bd.cacheHitPct || 0}% hit)</strong></div>
        </div>
        ${Array.isArray(diff.addedItems) && diff.addedItems.length ? `
          <div class="ts-subhdr">Added in Call #${sc.seq} (click to inspect)</div>
          <div class="ts-mini-list">
            ${diff.addedItems.map(it => `
              <button type="button" class="ts-mini-row" data-ts-select="${esc(it.id)}" data-ts-tab="section">
                <span class="ts-kind-tag ts-k-${esc(it.kind)}">${esc(kindShort(it.kind))}</span>
                <span class="ts-mini-lbl">${esc(it.label)}</span>
                <span class="ts-mini-tok">+${fmtTokens(it.tokens, true)}</span>
              </button>
            `).join('')}
          </div>
        ` : ''}
      </section>
    ` : `<section class="ts-card"><h3>First API call</h3><div class="ts-hint">No earlier call to diff against. Select Call #2 or later in the scrubber above to inspect deltas.</div></section>`;

    const cacheCardHtml = `
      <section class="ts-card">
        <h3>Token &amp; Cache Accounting (Call #${sc.seq})</h3>
        <div class="ts-meta-grid">
          <div class="ts-meta-item"><span>Cached read</span><strong>${numFmt(bd.cacheRead)} (${bd.cacheHitPct || 0}%)</strong></div>
          <div class="ts-meta-item"><span>Cache write</span><strong>${numFmt(bd.cacheWrite)}</strong></div>
          <div class="ts-meta-item"><span>Fresh input</span><strong>${numFmt(bd.inputNew)}</strong></div>
          <div class="ts-meta-item"><span>Output</span><strong>${numFmt(bd.output)}${bd.thinking > 0 ? ` (${numFmt(bd.thinking)} thinking)` : ''}</strong></div>
        </div>
      </section>
    `;

    const compHtml = compactions.length ? `
      <section class="ts-card">
        <h3>Compactions (${compactions.length})</h3>
        ${compactions.map(cp => `
          <details class="ts-subcard" open>
            <summary>▤ Compaction #${cp.idx}${cp.beforeTokens ? ` · ${fmtTokens(cp.beforeTokens)} → ${fmtTokens(cp.afterTokens || 0)}` : ''} <span class="ts-pill">${esc(cp.source || 'compact')}</span></summary>
            ${Array.isArray(cp.preservedUserIntents) && cp.preservedUserIntents.length ? `
              <div class="ts-intents">
                <div class="ts-subhdr">Preserved user intents (${cp.preservedUserIntents.length})</div>
                <ul>${cp.preservedUserIntents.map(q => `<li>${esc(q)}</li>`).join('')}</ul>
              </div>
            ` : ''}
            <pre class="ts-pre">${esc(cp.summary || '')}</pre>
          </details>
        `).join('')}
      </section>
    ` : '';

    const manifestHtml = manifest ? (() => {
      const rows = [];
      const addChips = (lbl, arr) => {
        if (!Array.isArray(arr) || !arr.length) return;
        rows.push(`<div class="ts-man-row"><div class="ts-subhdr">${esc(lbl)} (${arr.length})</div><div class="ts-chips">${arr.map(x => `<span class="ts-chip">${esc(x)}</span>`).join('')}</div></div>`);
      };
      addChips('Prompt sections', manifest.promptSections);
      addChips('Loaded skills', manifest.skills);
      addChips('Subagents', manifest.subagents);
      addChips('Middlewares', manifest.middlewares);
      addChips('Tools', manifest.tools);
      addChips('Attachments', manifest.attachments);
      addChips('Turn context', manifest.turnContext);
      addChips('Workspaces', manifest.workspaceRoots);
      if (Array.isArray(manifest.lanes) && manifest.lanes.length) {
        const totB = manifest.lanes.reduce((s, l) => s + Number(l.bytes || 0), 0) || 1;
        rows.push(`
          <div class="ts-man-row">
            <div class="ts-subhdr">Provider wire lanes (${manifest.lanes.length})</div>
            <div class="ts-mini-list">
              ${manifest.lanes.map(l => `
                <div class="ts-mini-row is-static">
                  <span class="ts-mini-lbl">${esc(l.lane)}${l.destination ? ' → ' + esc(l.destination) : ''}</span>
                  <span class="ts-mini-bar-wrap"><span class="ts-mini-bar ts-k-system" style="width:${Math.max(2, Math.round((Number(l.bytes || 0) / totB) * 100))}%"></span></span>
                  <span class="ts-mini-tok">${fmtBytes(l.bytes)}</span>
                </div>
              `).join('')}
            </div>
          </div>
        `);
      }
      return rows.length ? `<section class="ts-card"><h3>Runtime Manifest</h3>${rows.join('')}</section>` : '';
    })() : '';

    const extrasHtml = (attached.length || handoffs.length) ? `
      <section class="ts-card">
        <h3>Chattering Attachments &amp; Handoffs</h3>
        ${attached.map(p => `<details class="ts-subcard"><summary>▤ ${esc(p.label)} <span class="ts-pill">${esc(p.kind)} · ~${fmtTokens(p.estTokens, true)}</span></summary><pre class="ts-pre">${esc(p.preview || '')}</pre></details>`).join('')}
        ${handoffs.map(h => `<details class="ts-subcard"><summary>⇄ ${esc(h.summary)}</summary><pre class="ts-pre">${esc(h.preview || '')}</pre></details>`).join('')}
      </section>
    ` : '';

    const footHtml = tr.meta && tr.meta.nativeSessionPath
      ? `<div class="ts-foot-path">Native log: <code>${esc(String(tr.meta.nativeSessionPath).replace(/^\/home\/[^/]+/, '~'))}</code></div>`
      : '';

    return `<div class="ts-diff-wrap">${diffHtml}${cacheCardHtml}${compHtml}${manifestHtml}${extrasHtml}${footHtml}</div>`;
  }

  render({ preserveSearchFocus = false } = {}) {
    if (!this.hostEl || !this.openState) return;
    const prevFocusSearch = preserveSearchFocus && document.activeElement && document.activeElement.matches('[data-ts-search]');
    const selStart = prevFocusSearch ? document.activeElement.selectionStart : null;
    const selEnd = prevFocusSearch ? document.activeElement.selectionEnd : null;
    const prevTree = this.hostEl.querySelector('.ts-tree');
    const prevTreeScroll = prevTree ? prevTree.scrollTop : 0;
    const prevScrub = this.hostEl.querySelector('.ts-scrubber-bars');
    const prevScrubScroll = prevScrub ? prevScrub.scrollLeft : 0;

    const tr = this.trace;
    const meta = (tr && tr.meta) || {};
    const fid = (tr && tr.fidelity) || {};
    const dockLabel = this.dockMode === 'full' ? '◫ Split' : '⛶ Full';
    const dockTitle = this.dockMode === 'full' ? 'Dock side-by-side next to chat' : 'Expand to full workspace';

    const topbarHtml = `
      <header class="ts-topbar">
        <div class="ts-top-left">
          <button type="button" class="ts-back-btn" data-ts-act="close" title="Return to conversation (Esc)">← Back</button>
          <span class="ts-title" title="${esc(this.title)}">Trace · ${esc(this.title)}</span>
          ${meta.harnessLabel ? `<span class="ts-pill">${esc(meta.harnessLabel)}${meta.concreteModel || meta.model ? ' · ' + esc(meta.concreteModel || meta.model) : ''}</span>` : ''}
          ${fid.badge ? `<button type="button" class="ts-fid-pill ts-fid-${esc(fid.level || 'reconstructed')}" data-ts-act="open-wire-tab" title="${esc(fid.title || '')}">${esc(fid.badge)}</button>` : ''}
        </div>
        <div class="ts-top-right">
          <input type="search" class="ts-search" data-ts-search value="${esc(this.searchQuery)}" placeholder="Search trace (/)" aria-label="Search trace sections and content" />
          <button type="button" class="ts-act-btn" data-ts-act="toggle-dock" title="${esc(dockTitle)}">${dockLabel}</button>
          <button type="button" class="ts-act-btn" data-ts-act="refresh" title="Reload live telemetry">↻</button>
        </div>
      </header>
    `;

    let bodyHtml = '';
    if (this.loading && !tr) {
      bodyHtml = `<div class="ts-loading">Reading complete trace &amp; wire telemetry…</div>`;
    } else if (this.error && !tr) {
      bodyHtml = `<div class="ts-empty">${esc(this.error)}</div>`;
    } else if (tr) {
      const rightBody = this.rightTab === 'wire'
        ? this._renderWireInspector(tr)
        : this.rightTab === 'diff'
          ? this._renderDiffAndCacheTab(tr)
          : this._renderSectionInspector(tr);

      bodyHtml = `
        <div class="ts-macro">
          ${this._renderScrubber(tr)}
          ${this._renderRibbon(tr)}
        </div>
        <div class="ts-workbench">
          ${this._renderOutlinePane(tr)}
          <section class="ts-detail-pane" aria-label="Section and wire inspector">
            <div class="ts-detail-tabs" role="tablist">
              <button type="button" role="tab" aria-selected="${this.rightTab === 'section'}" class="ts-dtab${this.rightTab === 'section' ? ' active' : ''}" data-ts-tab="section">Section Zoom</button>
              <button type="button" role="tab" aria-selected="${this.rightTab === 'wire'}" class="ts-dtab${this.rightTab === 'wire' ? ' active' : ''}" data-ts-tab="wire">Provider Wire</button>
              <button type="button" role="tab" aria-selected="${this.rightTab === 'diff'}" class="ts-dtab${this.rightTab === 'diff' ? ' active' : ''}" data-ts-tab="diff">Call Diff &amp; Cache</button>
            </div>
            <div class="ts-detail-body">${rightBody}</div>
          </section>
        </div>
      `;
    }

    this.hostEl.innerHTML = `<div class="ts-shell">${topbarHtml}${bodyHtml}</div>`;

    const nextTree = this.hostEl.querySelector('.ts-tree');
    if (nextTree && prevTreeScroll) nextTree.scrollTop = prevTreeScroll;
    const nextScrub = this.hostEl.querySelector('.ts-scrubber-bars');
    if (nextScrub && prevScrubScroll) nextScrub.scrollLeft = prevScrubScroll;

    if (prevFocusSearch) {
      const inp = this.hostEl.querySelector('[data-ts-search]');
      if (inp) {
        inp.focus();
        try { if (selStart != null) inp.setSelectionRange(selStart, selEnd); } catch {}
      }
    }
  }
}
