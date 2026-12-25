// Fast, safe Markdown + KaTeX renderer for Chattering v2.
// - Standalone: zero-dependency GFM renderer (tables, headings, code blocks,
//   task lists, strikethrough, blockquotes, horizontal rules, safe links)
//   plus on-demand vendored KaTeX math ($...$, $$...$$, \(...\), \[...\], ```math).
// - Embedded inside v1: delegates to v1's full `window.mdRender()` so syntax
//   highlighting, KaTeX math, Mermaid diagrams, scientific paper citation cards,
//   and clickable file paths all work natively.

let customMarkdownRenderer = null;

export function setMarkdownRenderer(fn) {
  customMarkdownRenderer = typeof fn === 'function' ? fn : null;
}

export function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const KATEX_CSS_SRC = '/vendor/katex/0.19.1/katex.min.css';
const KATEX_JS_SRC = '/vendor/katex/0.19.1/katex.min.js';
const KATEX_COPY_SRC = '/vendor/katex/0.19.1/copy-tex.min.js';
let standaloneKatexLoad = null;
let standaloneObserverInstalled = false;

function loadStandaloneKatex() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return Promise.resolve(null);
  if (window.__katexReady && window.katex) return Promise.resolve(window.katex);
  if (typeof window.ensureKatex === 'function') {
    window.ensureKatex();
    return Promise.resolve(null);
  }
  if (!standaloneKatexLoad) {
    const cssP = new Promise((ok, bad) => {
      if (document.querySelector(`link[href="${KATEX_CSS_SRC}"]`)) { ok(); return; }
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = KATEX_CSS_SRC;
      link.onload = ok;
      link.onerror = () => bad(new Error('katex.min.css failed to load'));
      document.head.appendChild(link);
    });
    const jsP = window.katex ? Promise.resolve() : new Promise((ok, bad) => {
      const s = document.createElement('script');
      s.src = KATEX_JS_SRC;
      s.onload = ok;
      s.onerror = () => bad(new Error('katex.min.js failed to load'));
      document.head.appendChild(s);
    });
    const load = Promise.all([cssP, jsP]).then(() => {
      window.__katexReady = true;
      if (!document.querySelector(`script[src="${KATEX_COPY_SRC}"]`)) {
        const c = document.createElement('script');
        c.src = KATEX_COPY_SRC;
        c.defer = true;
        document.head.appendChild(c);
      }
      return window.katex;
    });
    load.catch(() => { if (standaloneKatexLoad === load) standaloneKatexLoad = null; });
    standaloneKatexLoad = load;
  }
  return standaloneKatexLoad;
}

export function hydrateMathIn(root) {
  if (typeof document === 'undefined') return;
  const scope = root || document;
  const nodes = [...scope.querySelectorAll('.md-math:not([data-math-done])')];
  if (!nodes.length) return;
  loadStandaloneKatex().then(kx => {
    if (!kx) return;
    for (const el of nodes) {
      if (el.dataset.mathDone || !el.isConnected) continue;
      const tex = (el.textContent || '').trim();
      const displayMode = el.dataset.mathDisplay === '1';
      el.dataset.mathDone = '1';
      if (!tex) continue;
      el.innerHTML = kx.renderToString(tex, { displayMode, throwOnError: false, strict: false });
    }
  }).catch(() => {});
}

function requestStandaloneKatex() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (typeof window.ensureKatex === 'function') {
    window.ensureKatex();
    return;
  }
  if (!standaloneObserverInstalled && document.body && typeof MutationObserver !== 'undefined') {
    standaloneObserverInstalled = true;
    let t = null;
    new MutationObserver(() => {
      if (!document.querySelector('.md-math:not([data-math-done])')) return;
      clearTimeout(t);
      t = setTimeout(() => hydrateMathIn(document), 16);
    }).observe(document.body, { childList: true, subtree: true });
  }
  loadStandaloneKatex().then(() => hydrateMathIn(document)).catch(() => {});
}

function renderMathHtml(tex, displayMode) {
  const body = String(tex ?? '').trim();
  if (!body) return '';
  const cls = displayMode ? 'md-math md-math-block' : 'md-math';
  const dm = displayMode ? '1' : '0';
  const kx = typeof window === 'undefined'
    ? globalThis.katex
    : (window.__katexReady && window.katex ? window.katex : null);
  if (kx && typeof kx.renderToString === 'function') {
    return `<span class="${cls}" data-math-display="${dm}" data-math-done="1">${kx.renderToString(body, { displayMode: !!displayMode, throwOnError: false, strict: false })}</span>`;
  }
  requestStandaloneKatex();
  return `<span class="${cls}" data-math-display="${dm}">${esc(body)}</span>`;
}

function renderInline(line) {
  const s = String(line ?? '');
  const codeSpans = [];
  const mathSpans = [];
  let tokens = '';
  let plainBuf = '';
  const flushPlain = () => {
    if (plainBuf) { tokens += esc(plainBuf); plainBuf = ''; }
  };

  let i = 0;
  while (i < s.length) {
    // 1. Backtick code span
    if (s[i] === '`') {
      let t = i;
      while (t < s.length && s[t] === '`') t++;
      const ticks = t - i;
      let k = t, close = -1;
      while (k < s.length) {
        if (s[k] === '`') {
          let e = k;
          while (e < s.length && s[e] === '`') e++;
          if (e - k === ticks) { close = k; break; }
          k = e;
        } else {
          k++;
        }
      }
      if (close !== -1 && close > t) {
        flushPlain();
        const rawBody = s.slice(t, close);
        const stripped = (ticks > 1 && rawBody.length >= 2 && rawBody[0] === ' ' && rawBody[rawBody.length - 1] === ' ' && /[^ ]/.test(rawBody))
          ? rawBody.slice(1, -1)
          : rawBody;
        const idx = codeSpans.push(`<code>${esc(stripped)}</code>`) - 1;
        tokens += `\u0000C${idx}\u0000`;
        i = close + ticks;
        continue;
      }
      plainBuf += s.slice(i, t);
      i = t;
      continue;
    }

    // 2. Escaped \$ or LaTeX \(...\) / \[...\]
    if (s[i] === '\\' && i + 1 < s.length) {
      if (s[i + 1] === '$') {
        plainBuf += (i === 0 || !/[:A-Za-z0-9_\\]/.test(s[i - 1])) ? '$' : '\\$';
        i += 2;
        continue;
      }
      if ((s[i + 1] === '(' || s[i + 1] === '[') && (i === 0 || !/[:A-Za-z0-9_\\]/.test(s[i - 1]))) {
        const isDisp = s[i + 1] === '[';
        const closeSeq = isDisp ? '\\]' : '\\)';
        const closeIdx = s.indexOf(closeSeq, i + 2);
        if (closeIdx !== -1 && (!isDisp || (s[closeIdx + 2] !== '(' && s[closeIdx + 2] !== '['))) {
          const body = s.slice(i + 2, closeIdx);
          if (body.trim()) {
            flushPlain();
            const idx = mathSpans.push(renderMathHtml(body, isDisp)) - 1;
            tokens += `\u0000M${idx}\u0000`;
            i = closeIdx + 2;
            continue;
          }
        }
      }
    }

    // 3. Inline $$...$$ display math
    if (s[i] === '$' && s[i + 1] === '$' && s[i + 2] !== '$' && (i === 0 || s[i - 1] !== '\\')) {
      let j = i + 2, close = -1;
      while (j < s.length - 1) {
        if (s[j] === '\\') { j += 2; continue; }
        if (s[j] === '$' && s[j + 1] === '$' && s[j + 2] !== '$') { close = j; break; }
        j++;
      }
      if (close !== -1 && s.slice(i + 2, close).trim()) {
        flushPlain();
        const idx = mathSpans.push(renderMathHtml(s.slice(i + 2, close), true)) - 1;
        tokens += `\u0000M${idx}\u0000`;
        i = close + 2;
        continue;
      }
    }

    // 4. Inline $...$ math (Pandoc / GFM currency-safe delimiters)
    if (s[i] === '$' && s[i + 1] !== '$' && (i === 0 || !/[A-Za-z0-9_\\$]/.test(s[i - 1])) && i + 1 < s.length && !/\s/.test(s[i + 1])) {
      let j = i + 1, nextDollar = -1;
      while (j < s.length) {
        if (s[j] === '\\') { j += 2; continue; }
        if (s[j] === '$') { nextDollar = j; break; }
        j++;
      }
      if (
        nextDollar > i + 1 &&
        s[nextDollar + 1] !== '$' &&
        !/[\s(\[{]/.test(s[nextDollar - 1]) &&
        (nextDollar + 1 >= s.length || !/[A-Za-z0-9_$\\]/.test(s[nextDollar + 1]))
      ) {
        flushPlain();
        const idx = mathSpans.push(renderMathHtml(s.slice(i + 1, nextDollar), false)) - 1;
        tokens += `\u0000M${idx}\u0000`;
        i = nextDollar + 1;
        continue;
      }
    }

    plainBuf += s[i];
    i++;
  }
  flushPlain();

  let out = tokens;
  // Strikethrough
  out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  // Bold + italic
  out = out.replace(/\*\*((?:[^*]|\*(?!\*))+?)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>');
  // Restore code spans before linkifying
  out = out.replace(/\u0000C(\d+)\u0000/g, (_, idx) => codeSpans[Number(idx)]);
  // Safe links (http, https, mailto only)
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  // Restore math spans last so KaTeX HTML/MathML is never touched by linkify
  if (mathSpans.length) {
    out = out.replace(/\u0000M(\d+)\u0000/g, (_, idx) => mathSpans[Number(idx)]);
  }
  return out;
}

function isTableSep(line) {
  return /^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
}

function splitTableRow(line) {
  const s = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const res = [];
  let cur = '', i = 0;
  while (i < s.length) {
    if (s[i] === '\\' && i + 1 < s.length) {
      if (s[i + 1] === '|') { cur += '|'; i += 2; continue; }
      cur += s[i] + s[i + 1];
      i += 2;
      continue;
    }
    if (s[i] === '`') {
      let t = i;
      while (t < s.length && s[t] === '`') t++;
      const ticks = t - i;
      let k = t, close = -1;
      while (k < s.length) {
        if (s[k] === '`') {
          let e = k;
          while (e < s.length && s[e] === '`') e++;
          if (e - k === ticks) { close = e; break; }
          k = e;
        } else k++;
      }
      if (close !== -1) { cur += s.slice(i, close); i = close; continue; }
    }
    if (s[i] === '$' && s[i + 1] !== '$' && (i === 0 || !/[A-Za-z0-9_\\$]/.test(s[i - 1])) && i + 1 < s.length && !/\s/.test(s[i + 1])) {
      let j = i + 1, nextDollar = -1;
      while (j < s.length) {
        if (s[j] === '\\') { j += 2; continue; }
        if (s[j] === '$') { nextDollar = j; break; }
        j++;
      }
      if (
        nextDollar > i + 1 &&
        s[nextDollar + 1] !== '$' &&
        !/[\s(\[{]/.test(s[nextDollar - 1]) &&
        (nextDollar + 1 >= s.length || !/[A-Za-z0-9_$\\]/.test(s[nextDollar + 1]))
      ) {
        cur += s.slice(i, nextDollar + 1);
        i = nextDollar + 1;
        continue;
      }
    }
    if (s[i] === '|') {
      res.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    cur += s[i];
    i++;
  }
  res.push(cur.trim());
  return res;
}

const indentOf = s => s.replace(/\t/g, '    ').length;

function stripIndent(line, cols) {
  if (cols <= 0) return line;
  let c = 0, cut = 0;
  while (cut < line.length && c < cols) {
    if (line[cut] === ' ') { c++; cut++; }
    else if (line[cut] === '\t') { c += 4; cut++; }
    else break;
  }
  return line.slice(cut);
}

function matchDisplayMathAt(lines, i) {
  const line = lines[i];
  const sm = /^([ \t]*)\$\$(?!\$)[ \t]*(.+?)[ \t]*\$\$[ \t]*$/.exec(line);
  if (sm && !sm[2].includes('$$')) {
    return { indent: indentOf(sm[1]), body: sm[2], nextIdx: i + 1 };
  }
  const sb = /^([ \t]*)\\\[[ \t]*(.+?)[ \t]*\\\][ \t]*$/.exec(line);
  if (sb && !sb[2].includes('\\]')) {
    return { indent: indentOf(sb[1]), body: sb[2], nextIdx: i + 1 };
  }
  const mm = /^([ \t]*)(?:\$\$(?!\$)|\\\[)[ \t]*(.*)$/.exec(line);
  if (mm) {
    const isBracket = line.trimStart().startsWith('\\[');
    const closeRe = isBracket ? /^(.*)\\\][ \t]*$/ : /^(.*?)(?<!\\)\$\$[ \t]*$/;
    let closeIdx = -1;
    for (let k = i + 1; k < lines.length; k++) {
      if (/^[ \t]*(`{3,}|~{3,})/.test(lines[k])) break;
      if (closeRe.test(lines[k])) { closeIdx = k; break; }
    }
    if (closeIdx !== -1) {
      const mathIndent = indentOf(mm[1]);
      const mathLines = [];
      if (mm[2].trim()) mathLines.push(mm[2]);
      for (let k = i + 1; k < closeIdx; k++) mathLines.push(stripIndent(lines[k], mathIndent));
      const tailMatch = closeRe.exec(lines[closeIdx]);
      if (tailMatch && tailMatch[1].trim()) mathLines.push(stripIndent(tailMatch[1], mathIndent));
      return { indent: mathIndent, body: mathLines.join('\n'), nextIdx: closeIdx + 1 };
    }
  }
  return null;
}

export function renderMarkdownBuiltin(mdText) {
  const src = String(mdText || '').replace(/\r\n/g, '\n');
  if (!src.trim()) return '';

  const lines = src.split('\n');
  const html = [];
  const lists = [];
  const closeList = () => {
    const l = lists.pop();
    if (l.liOpen) html.push('</li>');
    html.push(`</${l.tag}>`);
  };
  const closeLists = () => { while (lists.length) closeList(); };
  const openListItem = (tag, indent, bodyHtml, cls, start) => {
    while (lists.length && indent < lists[lists.length - 1].indent) closeList();
    let top = lists[lists.length - 1];
    if (top && top.indent === indent && top.tag !== tag) { closeList(); top = lists[lists.length - 1]; }
    if (!lists.length || indent > lists[lists.length - 1].indent) {
      html.push(tag === 'ol' && start > 1 ? `<ol start="${start}">` : `<${tag}>`);
      lists.push({ tag, indent, liOpen: false });
    }
    top = lists[lists.length - 1];
    if (top.liOpen) html.push('</li>');
    html.push(cls ? `<li class="${cls}">${bodyHtml}` : `<li>${bodyHtml}`);
    top.liOpen = true;
  };
  const isFenceLine = l => {
    const m = /^([ \t]*)(`{3,}|~{3,})(.*)$/.exec(l);
    return m && (m[2][0] !== '`' || !m[3].includes('`')) ? m : null;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block (top-level or indented inside a list item; ```math renders via KaTeX)
    const fence = isFenceLine(line);
    if (fence) {
      const fenceIndent = indentOf(fence[1]);
      const ch = fence[2][0];
      const len = fence[2].length;
      const lang = fence[3].trim().split(/\s+/)[0] || '';
      const closeRe = new RegExp(`^[ \\t]*${ch}{${len},}[ \\t]*$`);
      const codeLines = [];
      i++;
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(stripIndent(lines[i], fenceIndent));
        i++;
      }
      if (i < lines.length) i++;
      while (lists.length && fenceIndent <= lists[lists.length - 1].indent) closeList();
      if (lang === 'math') {
        html.push(renderMathHtml(codeLines.join('\n'), true));
      } else {
        html.push(
          `<pre><button type="button" class="copy-code-btn" data-copy-code>Copy</button><code class="lang-${esc(lang)}">${esc(codeLines.join('\n'))}</code></pre>`
        );
      }
      continue;
    }

    // Display math block ($$...$$ or \[...\], top-level or indented inside a list item)
    const dmath = matchDisplayMathAt(lines, i);
    if (dmath) {
      while (lists.length && dmath.indent <= lists[lists.length - 1].indent) closeList();
      html.push(renderMathHtml(dmath.body, true));
      i = dmath.nextIdx;
      continue;
    }

    // Blank line (keeps open lists alive)
    if (!line.trim()) {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      closeLists();
      html.push('<hr />');
      i++;
      continue;
    }

    // GFM Table
    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      closeLists();
      const headers = splitTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${headers.map(h => `<th>${renderInline(h)}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${rows.map(r => `<tr>${headers.map((_, idx) => `<td>${renderInline(r[idx] || '')}</td>`).join('')}</tr>`).join('')}</tbody>`;
      html.push(`<div class="md-table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    // Heading
    const h = /^(#{1,6})\s+(.+)$/.exec(line);
    if (h) {
      closeLists();
      const lvl = h[1].length;
      html.push(`<h${lvl}>${renderInline(h[2])}</h${lvl}>`);
      i++;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      closeLists();
      const q = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        q.push(renderInline(lines[i].replace(/^>\s?/, '')));
        i++;
      }
      html.push(`<blockquote>${q.join('<br />')}</blockquote>`);
      continue;
    }

    // Unordered list item (including GFM task lists)
    const ulMatch = /^([ \t]*)[-*•]\s+(.*)$/.exec(line);
    if (ulMatch) {
      const body = ulMatch[2];
      const task = /^\[([ xX])\]\s+(.*)$/.exec(body);
      if (task) {
        const checked = task[1].toLowerCase() === 'x';
        openListItem('ul', indentOf(ulMatch[1]), `<input type="checkbox" disabled ${checked ? 'checked' : ''} /> ${renderInline(task[2])}`, 'md-task');
      } else {
        openListItem('ul', indentOf(ulMatch[1]), renderInline(body));
      }
      i++;
      continue;
    }

    // Ordered list item
    const olMatch = /^([ \t]*)(\d+)[.)]\s+(.*)$/.exec(line);
    if (olMatch) {
      openListItem('ol', indentOf(olMatch[1]), renderInline(olMatch[3]), '', Number(olMatch[2]));
      i++;
      continue;
    }

    // Indented continuation line inside an open list item
    if (lists.length && indentOf((line.match(/^[ \t]*/) || [''])[0]) > lists[lists.length - 1].indent) {
      html.push(' ' + renderInline(line.trim()));
      i++;
      continue;
    }

    // Paragraph
    closeLists();
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !isFenceLine(lines[i]) &&
      !matchDisplayMathAt(lines, i) &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^>\s?/.test(lines[i]) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !/^\s*([-*_])\1{2,}\s*$/.test(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1]))
    ) {
      para.push(renderInline(lines[i]));
      i++;
    }
    html.push(`<p>${para.join('<br />')}</p>`);
  }

  closeLists();
  return html.join('');
}

export function renderMarkdown(mdText) {
  if (customMarkdownRenderer) {
    try { return customMarkdownRenderer(String(mdText || '')); } catch {}
  }
  return renderMarkdownBuiltin(mdText);
}

export function renderDiffHtml(diffText) {
  return String(diffText || '')
    .split('\n')
    .map(line => {
      if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="diff-add">${esc(line)}</span>`;
      if (line.startsWith('-') && !line.startsWith('---')) return `<span class="diff-del">${esc(line)}</span>`;
      return esc(line);
    })
    .join('\n');
}
