/* reading-focus.js — what the person read of the AI's last reply, sent with
   their next message (design/112).

   Models write too much, and the person's attention is what their replies
   spend. So each message can carry a short note, appended at its end: which
   parts of the reply before it were read, skimmed, passed over or never on
   screen, and a firm instruction to write the next reply so it gets read.

   Two sources, both measured on the device the person reads on:
   - the screen (every device): how long each part of the reply was on
     screen, sampled once a second while the page is visible;
   - the eyes (a computer with the gaze tracker, ~/Projects/gaze): the lines
     of text the eyes rested on, read off the screen by its OCR, matched
     here to the reply's parts by their text. The tracker is good to about
     three lines, so everything is said per paragraph, list item, table row
     or code block, never per word.
   The raw gaze never leaves that computer: the page asks it directly
   (127.0.0.1) and keeps only the result.

   The note sits at the end of the person's message (never in the system
   prompt, which would undo the provider's cache on every turn). The server
   splits it off when it reads the conversation (`splitNote`, server.js
   parseConversationFile), so titles, memory and search see only what the
   person typed, and the transcript shows it folded.

   Off unless switched on, per device (Settings → model → conversation
   answers). No DOM or network in the pure part, which the server and the
   tests use. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ReadingFocus = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const TAG = 'user-focus';
  const NOTE_RE = new RegExp('\\s*<' + TAG + '>\\n?([\\s\\S]*?)\\n?</' + TAG + '>\\s*$');
  // About 250 words a minute: the time a part takes to read.
  const SECONDS_PER_WORD = 0.24;

  // The note at the end of a message, apart: { text, focus } (focus null
  // when there is none). Only a note that ends the message counts.
  function splitNote(text) {
    const s = String(text == null ? '' : text);
    if (s.indexOf('<' + TAG + '>') < 0) return { text: s, focus: null };
    const m = NOTE_RE.exec(s);
    if (!m) return { text: s, focus: null };
    return { text: s.slice(0, m.index), focus: m[1].trim() };
  }

  // Text as OCR and the page both give it: lowercase letters and digits.
  // OCR confuses I, l and 1 (it reads "AI" as "Al") and O with 0: those are
  // folded together on both sides.
  function normalize(s) {
    return String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .replace(/[l1|!]/g, 'i').replace(/0/g, 'o')
      .replace(/[^a-z0-9]+/g, ' ').trim();
  }
  function grams(norm) {
    const out = new Set();
    const s = ' ' + norm + ' ';
    for (let i = 0; i + 3 <= s.length; i++) out.add(s.slice(i, i + 3));
    return out;
  }
  function share(lineGrams, set) {
    if (!lineGrams.size) return 0;
    let hit = 0;
    for (const g of lineGrams) if (set.has(g)) hit++;
    return hit / lineGrams.size;
  }

  // Seconds the eyes spent on each part. blocks: [{ text }]; lines: the gaze
  // reader's [{ text, seconds }] for the whole screen. A line goes to the
  // part whose text holds most of it (at least `min`); lines from anything
  // else on the screen match nothing and are left out. A line found in two
  // parts alike (repeated text) is shared between them.
  function attribute(blocks, lines, min = 0.6) {
    const seconds = blocks.map(() => 0);
    const sets = blocks.map(b => grams(normalize(b.text)));
    const all = new Set();
    for (const s of sets) for (const g of s) all.add(g);
    for (const line of lines || []) {
      const norm = normalize(line && line.text);
      if (norm.length < 8 || !(line.seconds > 0)) continue;
      const lg = grams(norm);
      if (share(lg, all) < min) continue;
      let best = 0, at = [];
      sets.forEach((set, i) => {
        const sc = share(lg, set);
        if (sc > best + 1e-9) { best = sc; at = [i]; } else if (Math.abs(sc - best) <= 1e-9 && sc > 0) at.push(i);
      });
      if (best < min) continue;
      for (const i of at) seconds[i] += line.seconds / at.length;
    }
    return seconds;
  }

  function wordsOf(text) { return (String(text || '').match(/\S+/g) || []).length; }

  // Each part's level. view: seconds on screen per part; eyes: seconds the
  // eyes spent per part, or null when no tracker watched.
  function assess(blocks, view, eyes) {
    return blocks.map((b, i) => {
      if (b.heading) return null;
      const need = Math.max(3, wordsOf(b.text)) * SECONDS_PER_WORD;
      const shown = (view && view[i]) || 0;
      if (eyes) {
        const g = eyes[i] || 0;
        if (g >= 0.45 * need) return 'read';
        if (g >= 0.12 * need) return 'skimmed';
        if (g >= 0.15) return 'glanced';
        return shown >= 1.5 ? 'missed' : 'unseen';
      }
      if (shown >= 0.5 * need) return 'shown';
      return shown >= 1 ? 'passed' : 'unseen';
    });
  }

  const LEVELS = [
    ['read', 'Read'],
    ['skimmed', 'Skimmed'],
    ['glanced', 'Eyes only passed over'],
    ['missed', 'On screen, not looked at'],
    ['shown', 'On screen long enough to read (eyes not tracked)'],
    ['passed', 'Scrolled past'],
    ['unseen', 'Never on screen'],
  ];

  function quote(text, n = 7) {
    const w = String(text || '').replace(/\s+/g, ' ').trim().split(' ');
    return '“' + w.slice(0, n).join(' ') + (w.length > n ? '…' : '') + '”';
  }

  // Runs of parts at one level, named as briefly as they can be: a whole
  // section by its heading, one part by its opening words, several by the
  // first and the last.
  function runs(blocks, levels) {
    const sectionOf = [];
    let sec = -1;
    blocks.forEach((b, i) => { if (b.heading) sec = i; sectionOf[i] = sec; });
    const out = [];
    let cur = null;
    blocks.forEach((b, i) => {
      const lv = levels[i];
      if (!lv) return;
      if (cur && cur.level === lv && cur.sec === sectionOf[i]) { cur.to = i; cur.n++; return; }
      cur = { level: lv, sec: sectionOf[i], from: i, to: i, n: 1 };
      out.push(cur);
    });
    return out.map(r => {
      const inSection = blocks.filter((b, i) => !b.heading && sectionOf[i] === r.sec).length;
      let label;
      if (r.sec >= 0 && r.n === inSection && r.n > 1) label = 'section ' + quote(blocks[r.sec].text, 10) + ' (' + r.n + ' parts)';
      else if (r.n === 1) label = quote(blocks[r.from].text);
      else label = quote(blocks[r.from].text, 5) + ' to ' + quote(blocks[r.to].text, 5) + ' (' + r.n + ' parts)';
      return { level: r.level, label };
    });
  }

  // The note itself. Blocks: the reply's parts in order ({ text, heading }).
  function noteText({ blocks, view, eyes, eyeSeconds = 0 }) {
    const levels = assess(blocks, view, eyes);
    const parts = levels.filter(Boolean).length;
    if (!parts) return '';
    const words = blocks.reduce((n, b) => n + wordsOf(b.text), 0);
    const count = lv => levels.filter(x => x === lv).length;
    const lines = [];
    lines.push(eyes
      ? 'Measured, not reported: how the user\u2019s eyes went through your previous reply (eye tracker plus screen; per paragraph, approximate).'
      : 'Measured, not reported: how much of your previous reply was on the user\u2019s screen, and for how long (no eye tracker on this device: on screen is not the same as read).');
    lines.push('Your reply: ' + words + ' words in ' + parts + ' parts.' + (eyes
      ? ' Their eyes spent ' + Math.round(eyeSeconds) + ' s on it, time enough to read about ' + Math.round(eyeSeconds / SECONDS_PER_WORD) + ' words. Read ' + count('read') + ' of ' + parts + ' parts, skimmed ' + count('skimmed') + '.'
      : ''));
    const byLevel = new Map();
    for (const r of runs(blocks, levels)) {
      if (!byLevel.has(r.level)) byLevel.set(r.level, []);
      byLevel.get(r.level).push(r.label);
    }
    for (const [lv, name] of LEVELS) {
      const list = byLevel.get(lv);
      if (!list) continue;
      const shown = list.slice(0, 6);
      lines.push('- ' + name + ': ' + shown.join('; ') + (list.length > shown.length ? '; and ' + (list.length - shown.length) + ' more' : '') + '.');
    }
    lines.push('');
    lines.push(INSTRUCTION);
    return '<' + TAG + '>\n' + lines.join('\n') + '\n</' + TAG + '>';
  }

  const INSTRUCTION = [
    'This is the most reliable signal you have of what the user wants from you. Treat it as the verdict on your last reply: every part they skimmed or skipped cost them attention and gave them nothing. Their attention is the scarcest thing in this conversation; your job is to write what they will want to read and will take in.',
    '- Answer their message first, in the fewest words that fully do the job. Then stop.',
    '- Write more like the parts they read and none of the kinds of parts they skipped (recaps, lists of caveats, options they did not ask for, background, references they did not open).',
    '- Short paragraphs, plain words, the important thing first in each.',
    '- Never repeat what they read. Never mention this note, their reading, or what they missed; never tell them they did not read something.',
    '- If something they skipped truly matters for this message, say it again, shorter, where they will see it.',
    '- Read their message in this light: a question may come from a part they only skimmed.',
  ].join('\n');

  // Whether the tracker's answer can stand for the eyes. Its `paused` is
  // set by any gap of 3 s or more in the window (another program borrowed
  // the camera for a moment), so it is not a reason to drop the rest: what
  // counts is that it saw the eyes well for a while, and had its logs loaded.
  function eyesUsable(g) {
    if (!g || g.loading || !Array.isArray(g.lines)) return false;
    const tr = g.tracking || {};
    return (tr.seconds_seen_well || 0) >= 5;
  }

  const api = { TAG, splitNote, eyesUsable, normalize, attribute, assess, noteText, wordsOf, SECONDS_PER_WORD };

  // ---- In the page ----------------------------------------------------
  if (typeof window === 'undefined' || typeof document === 'undefined') return api;

  const PREF = 'chattering.readingFocus';
  const DEFAULT_URL = 'http://127.0.0.1:8719/api/attention';
  function prefs() {
    try { return Object.assign({ on: false, url: DEFAULT_URL }, JSON.parse(localStorage.getItem(PREF) || '{}')); }
    catch { return { on: false, url: DEFAULT_URL }; }
  }
  function setPrefs(p) {
    try { localStorage.setItem(PREF, JSON.stringify(Object.assign(prefs(), p))); } catch {}
    sync();
  }

  const BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, pre, tr, blockquote';
  // The reply now on screen: the assistant messages after the last message
  // of the person, in the conversation's transcript.
  function reply() {
    const tr = document.getElementById('conversationTranscript');
    if (!tr) return null;
    const msgs = [...tr.querySelectorAll('.msg.user, .msg.assistant')];
    let last = -1;
    msgs.forEach((m, i) => { if (m.classList.contains('user')) last = i; });
    const answers = msgs.slice(last + 1).filter(m => m.classList.contains('assistant'));
    if (!answers.length) return null;
    const asked = last >= 0 ? msgs[last] : null;
    const blocks = [];
    for (const msg of answers) {
      const md = msg.querySelector(':scope > .md');
      if (!md) continue;
      for (const el of md.querySelectorAll(BLOCKS)) {
        if (el.querySelector(BLOCKS)) continue; // the innermost part only
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        blocks.push({ el, msg, text, heading: /^H[1-6]$/.test(el.tagName) });
      }
    }
    const key = answers[0].dataset.msgKey || '';
    const id = key + '|' + (asked ? asked.dataset.ts || asked.dataset.eid || 'asked' : 'start');
    const askedAt = asked && asked.dataset.ts ? Date.parse(asked.dataset.ts) : NaN;
    return { id, key, blocks, askedAt };
  }
  function sigOf(b, i) { return i + ':' + normalize(b.text).slice(0, 40); }

  // Seconds on screen, per reply and part (the last few replies only).
  const seen = new Map(); // reply id -> Map(sig -> seconds)
  function scrollerOf(el) {
    for (let p = el && el.parentElement; p; p = p.parentElement) {
      const o = getComputedStyle(p).overflowY;
      if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight) return p;
    }
    return null;
  }
  function clip(a, b) {
    return { top: Math.max(a.top, b.top), bottom: Math.min(a.bottom, b.bottom) };
  }
  let timer = 0, warm = 0;
  function tick() {
    if (document.visibilityState !== 'visible') return;
    const r = reply();
    if (!r || !r.blocks.length) return;
    if (!seen.has(r.id)) {
      seen.set(r.id, new Map());
      while (seen.size > 12) seen.delete(seen.keys().next().value);
    }
    const map = seen.get(r.id);
    const vh = window.innerHeight;
    const sc = scrollerOf(r.blocks[0].msg);
    let box = { top: 0, bottom: vh };
    if (sc) box = clip(box, sc.getBoundingClientRect());
    r.blocks.forEach((b, i) => {
      const rect = b.el.getBoundingClientRect();
      if (!rect.height) return;
      const c = clip(clip(rect, box), b.msg.getBoundingClientRect());
      const h = c.bottom - c.top;
      if (h <= 0) return;
      const part = Math.min(1, h / Math.min(rect.height, vh * 0.5));
      if (part < 0.25) return;
      const s = sigOf(b, i);
      map.set(s, (map.get(s) || 0) + part);
    });
  }
  // The gaze reader loads new rows when asked: asking now and then keeps
  // the answer at send time quick.
  function warmUp() {
    const now = Date.now() / 1000;
    fetchGaze(now - 60, now, 4000).catch(() => {});
  }
  function sync() {
    const on = prefs().on;
    if (on && !timer) { timer = setInterval(tick, 1000); warm = setInterval(warmUp, 30000); warmUp(); }
    if (!on && timer) { clearInterval(timer); clearInterval(warm); timer = warm = 0; seen.clear(); }
  }

  async function fetchGaze(t0, t1, ms) {
    const url = prefs().url || DEFAULT_URL;
    const u = url + (url.includes('?') ? '&' : '?') + 't0=' + t0.toFixed(1) + '&t1=' + t1.toFixed(1);
    const r = await fetch(u, { signal: AbortSignal.timeout(ms), cache: 'no-store', credentials: 'omit' });
    if (!r.ok) throw new Error('gaze ' + r.status);
    return r.json();
  }
  let lastGaze = { ok: null, at: 0, why: '' };

  // The note for a message about to be sent, or '' (off, no reply above,
  // nothing measured).
  async function note() {
    if (!prefs().on) return '';
    const r = reply();
    if (!r || !r.blocks.length) return '';
    tick(); // the last second counts too
    const map = seen.get(r.id) || new Map();
    const view = r.blocks.map((b, i) => map.get(sigOf(b, i)) || 0);
    let eyes = null, eyeSeconds = 0;
    const t1 = Date.now() / 1000;
    const t0 = Math.max(Number.isFinite(r.askedAt) ? r.askedAt / 1000 : t1 - 1800, t1 - 7200);
    try {
      const g = await fetchGaze(t0, t1, 2500);
      if (eyesUsable(g)) {
        eyes = attribute(r.blocks, g.lines || []);
        eyeSeconds = eyes.reduce((a, b) => a + b, 0);
      }
      lastGaze = { ok: !!eyes, at: Date.now(), why: eyes ? '' : 'the tracker was not watching' };
    } catch (e) {
      lastGaze = { ok: false, at: Date.now(), why: e.message || 'no gaze tracker here' };
    }
    if (!eyes && view.every(s => s === 0)) return '';
    return noteText({ blocks: r.blocks, view, eyes, eyeSeconds });
  }
  // The message as sent: the person's words, then the note.
  async function attach(prompt) {
    let n = '';
    try { n = await note(); } catch {}
    return n ? String(prompt).replace(/\s+$/, '') + '\n\n' + n : prompt;
  }

  function settingsHtml(esc) {
    const p = prefs();
    return '<label class="set-check"><input id="setReadingFocus" type="checkbox"' + (p.on ? ' checked' : '') + '> tell the AI what I read of its last reply (on this device)</label>' +
      '<div class="set-help">Each message you send ends with a short note: which parts of the reply before it you read, skimmed or never had on screen, and a firm instruction to write so you will read it. Measured here: how long each part was on screen, and, on a computer with the gaze tracker (~/Projects/gaze), where your eyes rested, per paragraph. Your gaze stays on this computer; only the note is sent. The note shows folded under your message. About 200 to 400 words more per message.</div>' +
      '<div class="set-help" id="setReadingFocusState"></div>';
  }
  function bindSettings() {
    const box = document.getElementById('setReadingFocus');
    if (!box) return;
    const state = document.getElementById('setReadingFocusState');
    const show = async () => {
      if (!state) return;
      if (!prefs().on) { state.textContent = ''; return; }
      state.textContent = 'Looking for the gaze tracker…';
      try {
        const now = Date.now() / 1000;
        const g = await fetchGaze(now - 120, now, 5000);
        const tr = g.tracking || {};
        state.textContent = g.loading ? 'Gaze tracker found, still loading its logs.'
          : 'Gaze tracker found: eyes seen well ' + Math.round(tr.seconds_seen_well || 0) + ' s of the last 2 minutes.';
      } catch (e) {
        state.textContent = 'No gaze tracker reachable on this device (' + (e.message || e) + '): notes say only what was on screen.';
      }
    };
    box.onchange = () => { setPrefs({ on: box.checked }); show(); };
    show();
  }

  sync();
  return Object.assign(api, { attach, note, prefs, setPrefs, settingsHtml, bindSettings, lastGaze: () => lastGaze });
});
