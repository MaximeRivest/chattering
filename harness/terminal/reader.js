'use strict';
// Terminal state → interaction document. Pure: same snapshot, same document.
//
// Every element keeps the buffer rows it came from (`rows`), so the page can
// always fall back to the faithful cells, and every action is defined as
// terminal input whose effect is checked against the next snapshot.
//
// Generic structures (no CLI knowledge):
//   rules     full-width box-drawing lines that frame regions
//   composer  the framed region holding the cursor, after a prompt glyph;
//             dim text there is a placeholder, not input
//   menu      rows under the composer shaped "  label   description";
//             the selected row is the one styled unlike its siblings
//   choice    a block of options where one row carries a marker glyph and
//             the others the same indent: a dialog the keyboard answers
//   status    a "working" line (spinner glyph, "esc to interrupt")
//   live      anything on screen not understood: kept, shown as cells
// A profile (profiles.js) adds the program's own marks and patterns.

const { PROFILES, screenRules } = require('./profiles');
const CLAUDE = PROFILES.claude, GENERIC = PROFILES.generic;

// A frame line: box-drawing across most of the width. It may carry a label
// inside ("── ⠦ Working ───", Pi), which is kept as the line's label.
const RULE_CH = /[─━═—-]/g;
const isRule = (l, cols) => {
  const t = l.text;
  if (t.length < cols * 0.6 || !/^[─━═—-]/.test(t)) return false;
  return (t.match(RULE_CH) || []).length >= t.length * 0.7;
};
const ruleLabel = l => l.text.replace(RULE_CH, ' ').replace(/\s+/g, ' ').trim();
const flags = run => run.s.split('|')[0];
const fgOf = runs => { const r = runs.find(x => x.t.trim()); return r ? r.s.split('|')[1] : ''; };

// Programs pad with no-break spaces (Claude Code: "❯\u00a0"): read them as spaces.
const nb = t => t.replace(/\u00a0/g, ' ');

function readDocument(snap, profileOrRules = CLAUDE) {
  const profile = screenRules(profileOrRules);
  const { cols, rows, base, cursor } = snap;
  const lines = snap.lines.map(l => ({ ...l, text: nb(l.text), runs: l.runs.map(r => ({ s: r.s, t: nb(r.t) })) }));
  const top = base, bottom = Math.min(lines.length, base + rows); // the visible screen
  const used = new Set();
  // Reprinted rows: at each restart, the longest run of earlier rows that
  // the restart prints again (old tail = new head) is the same content, not
  // new; it is left out. Blank rows alone never count as a match.
  const superseded = new Set();
  for (const at of snap.restarts || []) {
    let best = 0;
    for (let k = Math.min(at, lines.length - at, 600); k > 0; k--) {
      let ok = true, ink = 0;
      for (let i = 0; i < k && ok; i++) { const a = lines[at - k + i].text, b = lines[at + i].text; if (a !== b) ok = false; else if (a.trim()) ink++; }
      if (ok && ink) { best = k; break; }
    }
    for (let y = at - best; y < at; y++) superseded.add(y);
  }
  const doc = { profile: profile.name, revision: snap.revision, mode: 'unknown', transcript: [], composer: null, menu: null, choice: null, status: null, background: false, footer: [], live: [], panel: false };

  // ---- a choice dialog: one marked option, its siblings in its column ----
  const marker = new RegExp('^(\\s*)(' + profile.markers.map(m => m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')(\\s+)(\\S.*)$');
  // A status mark in front of an option (Pi marks the current model:
  // "→ ✓ claude…" over "    claude…"); its siblings' text starts past it.
  const STATUS = /^[✓✔●○◉•*] +/;
  const textCol = t => { const m = /^ *(?:[✓✔●○◉•*] +)?(?=\S)/.exec(t); return m ? m[0].length : -1; };
  const COUNTER = /^\(\d+\/\d+\)$/; // a long list's position: "(4/32)"
  // Whole words: "esc" inside "describe" or "enter" inside "center" is the
  // conversation's text, not how to answer.
  const HINT_NEAR = /\b(enter|esc(ape)?|confirm|cancel)\b/i;
  // A row that belongs to a list of its own: marked, or numbered.
  const LISTED = /^\s*\d+\.\s+\S/;
  const HINT_FAR = /\b(enter|esc(ape)?|confirm|cancel)\b/i;
  // The first confident dialog whose marked row lies in [from, to), or null.
  // `inside`: within a region that may be an input box (only a hint line,
  // inside the region, makes it a dialog there: a typed numbered list is not).
  function findChoice(from, to, { inside = false } = {}) {
    for (let y = from; y < to; y++) {
      if (used.has(y)) continue;
      const m = marker.exec(lines[y].text);
      if (!m) continue;
      const labelCol = m[1].length + m[2].length + m[3].length;
      const col = labelCol + ((STATUS.exec(m[4]) || [''])[0].length);
      // A sibling's text starts where the marked option's does (Pi pads a
      // sibling where the marked row has a status mark); a deeper line
      // continues the option above it; a list's position ends the list.
      const sibling = r => {
        const t = lines[r].text;
        if (used.has(r) || COUNTER.test(t.trim())) return false;
        return textCol(t) === col || (t.startsWith(' '.repeat(labelCol)) && /\S/.test(t[labelCol] || ''));
      };
      const wrapped = r => !used.has(r) && lines[r].text.startsWith(' '.repeat(col + 2)) && !!lines[r].text.trim();
      const opts = [];
      // Up to the first option: over its siblings and their wrapped
      // descriptions (deeper), never over a blank line; it starts at an
      // option, not at a description that belongs to something above.
      let s = y; while (s - 1 >= from && (sibling(s - 1) || wrapped(s - 1))) s--;
      while (s < y && !sibling(s)) s++;
      for (let r = s; r < to; r++) {
        const t = lines[r].text;
        // An option may be a name and, after a wide gap, a description
        // (Codex: "1. Ask for approval       Codex can read…"), whose wrapped
        // lines follow, deeper.
        // A number before the name may be followed by a wide gap instead of
        // a dot (Muse Code: "1  Trust and continue"): it is the option's
        // number, not a name with a description.
        const option = (text, selected) => {
          const n = /^(\d+)\s{2,}(\S.*)$/.exec(text);
          if (n) text = n[1] + '. ' + n[2];
          const g = /^(.*?\S)\s{2,}(\S.*)$/.exec(text);
          return { label: g ? g[1] : text, detail: g ? g[2] : '', selected, rows: [r] };
        };
        if (r === y) opts.push(option(m[4], true));
        else if (sibling(r)) opts.push(option(t.trim(), false));
        else if (opts.length && wrapped(r)) {
          // A line that filled the screen's width was cut, not ended, and a
          // program that wraps its own text may break after a hyphen inside a
          // word ("chattering-" / "live-test"): the next continues that word.
          const prev = lines[r - 1].text, next = t.trim();
          const cut = prev.length >= cols - 1 || (/[^\s-]-$/.test(prev) && /^[a-z0-9]/.test(next));
          const o = opts[opts.length - 1], sep = cut ? '' : ' ';
          if (o.detail) o.detail += sep + next; else o.label += sep + next;
          o.rows.push(r);
        }
        else break;
      }
      if (opts.length < 2) continue;
      const first = opts[0].rows[0], last = opts[opts.length - 1].rows.slice(-1)[0];
      // How to answer: just under the options, or a little lower inside the
      // dialog's frame, past its position and the option's description (Pi:
      // "(4/32)", "Register skills as…", "Enter/Space to change · Esc to
      // cancel"). Never a working line ("esc to interrupt"). Lower down only
      // for a list that is not above the input box: one above it is text in
      // the conversation.
      const far = !(doc.composer && doc.composer.rows[0] > last);
      let hint = null;
      for (let r = last + 1; r < Math.min(inside ? to : bottom, last + (far ? 8 : 4)); r++) {
        const t = lines[r].text;
        if (isRule(lines[r], cols) || used.has(r)) break;
        // Another list begins here: what is said under it is about it. An
        // echoed two-line message ("> first line" / "  second line", which
        // looks like a marked option and its sibling) just above a real
        // question took that question's last option ("4. No, cancel") for
        // its own "how to answer", and the message's lines were offered as
        // the answers (Antigravity, 2026-11-20).
        if (marker.test(t) || LISTED.test(t)) break;
        // An answer or a step of the conversation (the program's own mark
        // in front) is not how to answer either: a thought that happens to
        // say "cancel" under an echoed message made that message a question.
        if (profile.bullets.some(g => t.trimStart().startsWith(g + ' '))) break;
        if (profile.workingRe.some(re => re.test(t))) continue;
        if (r < last + 4 ? HINT_NEAR.test(t) : HINT_FAR.test(t)) { hint = { text: t.trim(), rows: [r] }; break; }
      }
      // Only a confident dialog is actionable: it says how to answer (a hint
      // line) or numbers its options. A marked line followed by an indented
      // one is also what an echoed two-line message looks like.
      const numbered = opts.filter(o => /^\d+\.\s/.test(o.label)).length >= 2;
      if (!hint && (inside || !numbered)) continue;
      return { opts, first, last, hint };
    }
    return null;
  }

  // ---- rules framing the cursor: the composer ----
  const rules = [];
  for (let y = top; y < bottom; y++) if (isRule(lines[y], cols)) rules.push(y);
  // The input box is a small framed region: the one holding the cursor, or
  // (a program that parks its cursor where it writes, as Pi does while it
  // answers) the bottom-most one, if it is in the lower half of the screen.
  const frames = [];
  const maxBox = profile.maxBox || 11; // a profile may allow a taller box (Muse Code's shows a whole paste)
  for (let i = 0; i + 1 < rules.length; i++) if (rules[i + 1] - rules[i] >= 2 && rules[i + 1] - rules[i] <= maxBox) frames.push([rules[i], rules[i + 1]]);
  const holding = frames.find(([a, b]) => cursor.y > a && cursor.y < b);
  // The cursor on a line that starts with a prompt mark, in no frame: that
  // line is the box (Codex), whatever frame lines are elsewhere (Codex
  // draws some around a finished answer).
  const onPromptLine = !holding && cursor.y >= top && cursor.y < bottom && lines[cursor.y]
    && profile.prompts.some(p => lines[cursor.y].text.startsWith(p + ' ') || lines[cursor.y].text === p);
  const lowest = !onPromptLine && frames.length && frames[frames.length - 1][0] >= top + rows / 2 ? frames[frames.length - 1] : null;
  let [above, below] = holding || lowest || (onPromptLine ? [null, null] : [rules.filter(y => y < cursor.y).pop(), rules.find(y => y > cursor.y)]);
  let cursorInBox = !!holding || (above != null && below != null && cursor.y > above && cursor.y < below);
  // No frame lines (Codex): the cursor's line starts with a prompt mark;
  // the box is that line and the indented lines that continue it, between
  // blank lines. `above`/`below` then stand for the lines around it.
  if ((above == null || below == null || below - above > 14) && cursor.y >= top && cursor.y < bottom) {
    let start = cursor.y;
    while (start > top && !profile.prompts.some(p => lines[start].text.startsWith(p + ' ') || lines[start].text === p) && /^ {2}\S/.test(lines[start].text)) start--;
    const t = lines[start].text;
    if (profile.prompts.some(p => t.startsWith(p + ' ') || t === p)) {
      let end = cursor.y;
      while (end + 1 < bottom && /^ {2}\S/.test(lines[end + 1].text)) end++;
      above = start - 1; below = end + 1;
      cursorInBox = true; // found from the cursor's own line: its column is the caret
    }
  }
  // A list dialog inside that region (Pi's /settings: its search line, a
  // marked list and how to answer, between two frame lines) is not part of
  // the box: the box ends above the list, read as a choice below; what
  // follows the frame is still the footer.
  let boxEnd = below;
  if (above != null && below != null && below - above > 3) {
    const list = findChoice(above + 2, below, { inside: true });
    if (list) { boxEnd = list.first; while (boxEnd - 1 > above + 1 && !lines[boxEnd - 1].text.trim()) boxEnd--; }
  }
  // "  label   description", optionally after a selection marker (Pi: →).
  const ITEM = /^(?: {0,6}([→❯›>▶]) +| {2,6})(\S.*?)\s{2,}(\S.*)$/;
  // A menu inside the box (Muse Code: "❯ /" and its commands under it,
  // between the same frame lines): the box is the prompt's line, the menu
  // is read from the line under it.
  let menuFrom = null;
  if (above != null && below != null && boxEnd - above > 2) {
    const first = lines[above + 1] ? lines[above + 1].text : '';
    const g = profile.prompts.find(p => first.startsWith(p + ' '));
    if (g && /^[/@]\S*$/.test(first.slice(g.length + 1).trim()) && ITEM.test(lines[above + 2].text)) { menuFrom = above + 2; boxEnd = menuFrom; }
  }
  if (above != null && below != null && below > above + 1) {
    const body = [];
    for (let y = above + 1; y < boxEnd; y++) body.push(y);
    const first = lines[body[0]] && lines[body[0]].text;
    let glyph = first != null && profile.prompts.find(p => first.startsWith(p + ' ') || first === p);
    // No glyph: a small framed region holding the cursor is still an input
    // box; its text starts at its left padding.
    let offset = glyph ? glyph.length + 1 : 0;
    if (!glyph && profile.glyphless && body.length && body.length <= 12) {
      const pads = body.map(y => lines[y].text).filter(t => t.trim()).map(t => t.length - t.trimStart().length);
      offset = pads.length ? Math.min(...pads) : cursorInBox ? cursor.x : 1;
      if (offset <= 6) glyph = '';
    }
    if (glyph !== false && glyph != null && (glyph || profile.glyphless)) {
      let text = '', placeholder = '', caret = null, softWraps = 0;
      body.forEach((y, i) => {
        const l = lines[y];
        let col = 0, typed = '', all = '', anyTyped = false;
        for (const run of l.runs) {
          const isDim = flags(run).includes('d');
          for (const ch of run.t) {
            if (col >= offset) { all += ch; if (!isDim) typed += ch; if (!isDim && ch.trim()) anyTyped = true; }
            col++;
          }
        }
        // Dim text with nothing typed is the placeholder (spaces between its words are not dim).
        const dim = anyTyped ? '' : all;
        typed = anyTyped ? all.replace(/\s+$/, '') : '';
        // A line break here is either one the person typed or the program
        // wrapping a long line (the terminal does not record which). Read it
        // as a wrap when the next word would not have fitted on the line.
        let joint = '\n';
        if (i) {
          const prev = text.slice(text.lastIndexOf('\n') + 1), word = typed.trimStart().split(/\s/)[0] || '';
          // A wrap at a space loses the space (it is drawn at the end of the
          // line, invisible); a wrap after "/" or "-" inside a path or word
          // (Codex breaks there) had none.
          if (prev.length + 1 + word.length > cols - offset - 4) { joint = /[^\s][/-]$/.test(prev) && word ? '' : ' '; softWraps++; }
        }
        if (y === cursor.y && cursorInBox) caret = text.length + (i ? joint.length : 0) + Math.max(0, cursor.x - offset);
        text += (i ? joint : '') + typed;
        if (!typed && dim.trim()) placeholder = dim.trim();
      });
      // Trailing spaces are invisible; the cursor standing past the last
      // letter of its line shows them.
      if (caret != null && caret > text.length) text += ' '.repeat(caret - text.length);
      if (!text.trim()) text = '';
      // A hint drawn in a plain colour, not dim (Muse Code's "Type @ to
      // search…"): the cursor waits before it, where typing would start.
      // Typed text puts the cursor after it.
      if (profile.hintAtCaret && text && caret === 0 && !text.includes('\n') && !placeholder) { placeholder = text.trim(); text = ''; }
      if (caret != null) caret = Math.min(caret, text.length);
      doc.composer = { prompt: glyph, text, placeholder, caret, softWraps, rows: [above, ...body, ...(boxEnd === below ? [below] : [])] };
      for (const y of doc.composer.rows) used.add(y);
      used.add(below); // the frame's last line, under a dialog too
      // A label in the frame (Pi: "⠦ Working") is the program's status.
      for (const y of [above, below]) {
        const label = lines[y] ? ruleLabel(lines[y]) : '';
        if (label && profile.frameWorkingRe.test(label)) doc.status = { working: true, text: label, rows: [y] };
      }

      // ---- what hangs under the composer: a dialog, a menu, or a footer ----
      // A dialog right under the box (Pi's /model: a search line, then its
      // list and how to answer, up to a frame line) is read as a choice
      // below; the menu and footer are looked for past its frame.
      let under = menuFrom != null ? menuFrom : below + 1;
      const list = menuFrom != null ? null : findChoice(under, bottom);
      // A completion list under "/" or "@" in the box (Antigravity's "/" menu
      // marks its selected command with "> " and shows "tab Complete") is a
      // menu, not a modal question waiting for an answer.
      const isCompletion = !!(list && /^\s*[/@]/.test(doc.composer.text)
        && (list.opts.every(o => /^[/@]/.test(o.label)) || (list.hint && /\btab\s+complete\b/i.test(list.hint.text))));
      if (list && !isCompletion && lines.slice(under, list.first).every(l => !l.text.trim())) {
        const end = (list.hint ? list.hint.rows[0] : list.last) + 1;
        let r = end; while (r < bottom && !isRule(lines[r], cols)) r++;
        if (r < bottom) used.add(r); // the frame line that closes it
        under = r < bottom ? r + 1 : bottom;
      }
      const items = [];
      // A list that marks its selected row: every row whose label starts in
      // that row's column is one of its items, above the mark or below it.
      let markedCol = null;
      for (let y = under; y < bottom && lines[y].text.trim(); y++) {
        const m = ITEM.exec(lines[y].text);
        if (m && m[1]) { markedCol = lines[y].text.indexOf(m[2], lines[y].text.indexOf(m[1]) + 1); break; }
      }
      let menuEnd = under;
      for (let y = under; y < bottom; y++) {
        const l = lines[y];
        const m = ITEM.exec(l.text);
        const inMarkedList = m && markedCol != null && l.text.indexOf(m[2]) === markedCol;
        if (m && (inMarkedList || ((m[1] || !/^ {4,}/.test(l.text) || (items.length && items[0].marked !== undefined)) && !/^ {8,}/.test(l.text)))) {
          items.push({ label: m[2], detail: m[3], fg: fgOf(l.runs), marked: !!m[1], col: l.text.indexOf(m[3], l.text.indexOf(m[2]) + m[2].length), rows: [y] });
          menuEnd = y + 1;
        }
        else if (items.length && /^ {8,}\S/.test(l.text)) { const it = items[items.length - 1]; it.detail += ' ' + l.text.trim(); it.rows.push(y); menuEnd = y + 1; }
        else if (!l.text.trim() && items.length) { menuEnd = y; break; }
        else if (!items.length) { if (l.text.trim()) doc.footer.push({ text: l.text.trim(), rows: [y] }); used.add(y); menuEnd = y + 1; }
        else { menuEnd = y; break; }
      }
      // A menu's descriptions start in one column; a status footer's right-
      // aligned fields do not.
      const starts = new Map(); for (const it of items) starts.set(it.col, (starts.get(it.col) || 0) + 1);
      const aligned = items.length >= 2 && Math.max(...starts.values()) >= Math.max(2, items.length * 0.6);
      // One suggestion left: a row under the box that completes what is
      // typed after "/" or "@" ("/perm" → "/permissions  …"). Any other
      // single row is a status line.
      // (Pi lists its commands without the "/": compared without it.)
      const bare = t => t.replace(/^[/@]/, '');
      const lastOne = items.length === 1 && /^[/@]\S*$/.test(doc.composer.text)
        && (bare(items[0].label).startsWith(bare(doc.composer.text)) || (items[0].marked && /^[/@]/.test(items[0].label)));
      if (!aligned && !lastOne) { for (const it of items) { doc.footer.push({ text: it.label + '  ' + it.detail, rows: it.rows }); for (const y of it.rows) used.add(y); } items.length = 0; }
      if (items.length >= 2) {
        // The selected row is styled unlike the others (here: another colour).
        const count = new Map(); for (const it of items) count.set(it.fg, (count.get(it.fg) || 0) + 1);
        const marked = items.findIndex(it => it.marked);
        const odd = marked >= 0 ? marked : items.findIndex(it => count.get(it.fg) === 1);
        doc.menu = { items: items.map((it, i) => ({ label: it.label, detail: it.detail, selected: i === odd, rows: it.rows })), selected: odd };
        for (const it of items) for (const y of it.rows) used.add(y);
      } else if (lastOne) {
        doc.menu = { items: [{ label: items[0].label, detail: items[0].detail, selected: true, rows: items[0].rows }], selected: 0 };
        for (const y of items[0].rows) used.add(y);
      } else if (items.length === 1) { doc.footer.push({ text: items[0].label + '  ' + items[0].detail, rows: items[0].rows }); used.add(items[0].rows[0]); }
      // Trailing counts, navigation hints and status bar lines under an
      // unframed menu belong to the footer, not to `live`.
      if (doc.menu && menuFrom == null) {
        for (let y = menuEnd; y < bottom; y++) {
          const t = lines[y].text;
          if (used.has(y) || profile.workingRe.some(re => re.test(t))) continue;
          if (t.trim() && !isRule(lines[y], cols)) doc.footer.push({ text: t.trim(), rows: [y] });
          used.add(y);
        }
      }
    }
  }

  // ---- a choice dialog (findChoice) and the question just above it ----
  const found = findChoice(top, bottom);
  if (found) {
    const { opts, first, hint } = found;
    // The question: the text just above the options, up to a rule, two
    // blank lines in a row (what came before the question), or 14 lines.
    const q = [];
    let echoed = -1;
    for (let r = first - 1; r >= top && first - r <= 14; r--) {
      if (isRule(lines[r], cols) || used.has(r)) break;
      if (!lines[r].text.trim() && r - 1 >= top && !lines[r - 1].text.trim()) break;
      // A message echoed above ("> its first line"): the question begins
      // after it and after its wrapped lines.
      if (marker.test(lines[r].text)) { echoed = r; break; }
      q.unshift(r);
    }
    if (echoed >= 0) for (let r = echoed + 1; q.length && q[0] === r && /^\s+\S/.test(lines[r].text); r++) q.shift();
    while (q.length && !lines[q[0]].text.trim()) q.shift();
    for (const o of opts) { o.label = o.label.replace(/\s+/g, ' ').trim(); o.detail = o.detail.replace(/\s+/g, ' ').trim(); }
    doc.choice = {
      question: q.map(r => lines[r].text).join('\n').replace(/\n{3,}/g, '\n\n').trim(),
      options: opts.map((o, i) => ({ ...o, index: i, number: (/^(\d+)\.\s/.exec(o.label) || [])[1] || null, label: o.label.replace(/^\d+\.\s+/, '') })),
      selected: opts.findIndex(o => o.selected), hint, rows: [...q, ...opts.flatMap(o => o.rows), ...(hint ? hint.rows : [])],
    };
    for (const r of doc.choice.rows) used.add(r);
  }

  // ---- working status ----
  for (let y = top; y < bottom; y++) {
    if (used.has(y)) continue;
    const t = lines[y].text;
    if (doc.status) break;
    if (profile.workingRe.some(re => re.test(t))) { doc.status = { working: true, text: t.trim(), rows: [y] }; used.add(y); break; }
  }

  // No working line on screen, but the window title says it works (Claude
  // Code while it writes its answer): working, with no row of its own.
  if (!doc.status && profile.titleWorkingRe && snap.title && profile.titleWorkingRe.test(snap.title)) doc.status = { working: true, text: 'Working…', rows: [], fromTitle: true };

  // Background tasks (Antigravity's "N task(s) · /tasks" and running task
  // lines in its footer): separate from `doc.status` so the input box stays
  // open, while letting the server keep the session busy and quiet until
  // background work finishes or the agent asks a question.
  if (profile.backgroundRe.length && doc.footer.some(f => profile.backgroundRe.some(re => re.test(f.text)))) {
    doc.background = true;
  }

  // ---- transcript: everything above the live area, scrollback included ----
  let liveTop = Math.min(...[doc.composer && doc.composer.rows[0], doc.choice && doc.choice.rows[0], doc.status && doc.status.rows[0]].filter(v => v != null), bottom);
  // No input box, dialog or status on screen: the program is showing a
  // panel of its own (Claude Code's /usage, /help, /config…). It is the
  // live part, drawn as the program drew it, from its first rule (or the
  // top of the screen) down; the keys answer it.
  if (liveTop === bottom && !doc.composer && !doc.choice && !doc.status) {
    let r = top; while (r < bottom && !isRule(lines[r], cols)) r++;
    const from = r < bottom ? r : top;
    // An almost empty screen (a program clearing it before it redraws) is
    // not a panel: three lines of text at least.
    let ink = 0; for (let y = from; y < bottom; y++) if (lines[y].text.trim() && !isRule(lines[y], cols)) ink++;
    if (ink >= 3) { liveTop = from; doc.panel = true; }
  }
  doc.liveTop = liveTop; // where the live part starts (rows above it are history)
  let block = null;
  const start = (kind, y, text) => { block = { kind, text, rows: [y], stable: y < base }; doc.transcript.push(block); };
  for (let y = 0; y < liveTop; y++) {
    if (used.has(y) || superseded.has(y)) continue;
    const l = lines[y], t = l.text;
    // A running step's dot blinks (Claude Code: "● Bash(…)" / "  Bash(…)"):
    // the same step with its dot off, when it starts a block after a blank
    // line and reads as a tool call.
    const dotOff = profile.bullets.length && /^ {2}[A-Z][\w-]*\(/.test(t) && y > 0 && !lines[y - 1].text.trim();
    if (profile.bullets.some(g => t.startsWith(g + ' ')) || dotOff) {
      const body = t.slice(2);
      start(/^[A-Z][\w-]*\(.*\)?\s*$/.test(body) || /^[A-Z][\w-]*\(/.test(body) ? 'tool' : 'assistant', y, body);
    } else if (profile.result && t.trimStart().startsWith(profile.result)) {
      if (block) { block.result = (block.result ? block.result + '\n' : '') + t.trimStart().slice(2).trim(); block.rows.push(y); }
      else start('other', y, t.trim());
    } else if (/^[❯>] \S/.test(t) && (!block || block.kind !== 'user')) {
      start('user', y, t.slice(2));
    } else if (block && (/^ {2}\S/.test(t) || /^ {2,}/.test(t) || (!t && block.kind !== 'notice'))) {
      if (block.result != null && t.trim()) block.result += '\n' + t.trim(); // a wrapped result line
      else block.text += '\n' + t.replace(/^ {2}/, '');
      block.rows.push(y); if (y >= base) block.stable = false;
    } else if (t.trim()) {
      if (!block || block.kind !== 'notice') start('notice', y, t); else { block.text += '\n' + t; block.rows.push(y); }
    }
  }
  // Lines the program wrapped (the next word would not have fitted) are one
  // line of the message; short lines keep their break. Same rule as the composer.
  const unwrap = text => text.split('\n').reduce((acc, line, i, all) => {
    if (!i) return line;
    const prev = acc.slice(acc.lastIndexOf('\n') + 1), word = line.trimStart().split(/\s/)[0] || '';
    return acc + (line.trim() && prev.length + 1 + word.length > cols - 6 ? ' ' + line.trimStart() : '\n' + line);
  }, '');
  for (const b of doc.transcript) { b.text = b.text.replace(/\n+$/, ''); if (b.kind === 'user' || b.kind === 'assistant') b.text = unwrap(b.text); for (const y of b.rows) used.add(y); }

  // ---- anything left on screen: kept as a live block of cells ----
  let live = null;
  // A panel is one block, blank lines and all (it is one thing on screen).
  const lastInk = (() => { for (let y = bottom - 1; y >= top; y--) if (!used.has(y) && lines[y].text.trim()) return y; return top - 1; })();
  for (let y = top; y < bottom; y++) {
    const blankInsidePanel = doc.panel && live && !lines[y].text.trim() && y < lastInk;
    if (used.has(y) || (!lines[y].text.trim() && !blankInsidePanel)) { live = null; continue; }
    if (!live) { live = { rows: [], lines: [] }; doc.live.push(live); }
    live.rows.push(y); live.lines.push(lines[y].runs);
  }

  doc.mode = doc.choice ? 'choice' : doc.status ? 'working' : doc.composer ? 'compose' : doc.panel ? 'panel' : 'unknown';
  return doc;
}

module.exports = { readDocument, CLAUDE, GENERIC };
