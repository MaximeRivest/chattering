'use strict';
// ink-reader.js — Step 2: handwriting recognition + semantic structuring for .ink.svg.
// Pure orchestration module: zero filesystem or child_process access (design/106).
// Renders crisp line-labeled PNGs via ink-picture.js, calls an injected vision/OCR
// runner (owned by the requester's actor), and merges the result with ink-semantics.js.
const F = require('./ink-format.js');
const S = require('./ink-semantics.js');
const pictures = require('./ink-picture.js');

const SYSTEM_PROMPT = [
  'You are an accurate handwriting transcription and document-structuring engine.',
  'Read the handwritten (and any typed) note in the attached image carefully.',
  'Each detected handwriting line is outlined with a faint dashed box and labeled on the left with an ID such as L1, L2, L3.',
  'Return ONLY a valid JSON object matching this exact schema (no prose before or after, no markdown commentary):',
  '{',
  '  "lines": [ { "id": "L1", "text": "exact line transcription", "kind": "text|heading|todo|math|list|label", "confidence": 0.95 } ],',
  '  "text": "clean Markdown combining the note in reading order (preserve paragraphs, headings, - [ ] todos, formulas)",',
  '  "sentences": ["Complete grammatical sentence or standalone item in reading order."],',
  '  "todos": ["Action items or checkboxes, if any"],',
  '  "diagrams": ["Short description of any diagram or sketch, if any"],',
  '  "summary": "Optional one-sentence summary if the note has 3+ lines, else empty string"',
  '}',
  'Rules:',
  '- Transcribe faithfully in the original language (English, French, etc.). Never invent words that are not written.',
  '- Fix obvious cursive legibility ambiguity using surrounding context, but keep the author\'s exact wording.',
  '- If a line is a checkbox/bullet action item, set kind to "todo" and include it in "todos".',
  '- If a labeled line contains only a stray mark or unreadable scribble, return "" for its text and low confidence.',
].join('\n');

function buildReadPrompt(analysis, opts = {}) {
  const parts = [];
  if (opts.mode === 'selection') {
    parts.push('Transcribe this selected handwritten region.');
  } else {
    parts.push('Transcribe and structure this handwritten note page.');
  }
  if (analysis.lines.length) {
    parts.push(
      'Detected handwriting line labels in reading order: ' +
      analysis.lines.map(l => `${l.id} (${l.words.length} word${l.words.length === 1 ? '' : 's'})`).join(', ') +
      '.'
    );
  }
  if (analysis.drawings.length) {
    parts.push(`The page also contains ${analysis.drawings.length} non-writing diagram/sketch region(s). Briefly describe any diagram in "diagrams".`);
  }
  if (analysis.typedBlocks && analysis.typedBlocks.length) {
    const typed = analysis.typedBlocks.map(b => b.text).filter(Boolean).join('\n');
    if (typed) parts.push('Existing typed text already on the page:\n' + typed);
  }
  parts.push('Return ONLY the JSON object.');
  return parts.join('\n\n');
}

// Compute a tight, high-contrast crop around meaningful ink (excluding isolated
// stray dots far off in empty canvas space so the VLM sees large, legible ink).
function readingCrop(note, page, analysis) {
  const boxes = [];
  for (const ln of analysis.lines) boxes.push(ln.box);
  for (const d of analysis.drawings) boxes.push(d.box);
  for (const tb of analysis.typedBlocks || []) boxes.push(tb.box);
  if (!boxes.length) {
    const cb = F.contentBounds(page);
    if (!cb) return null;
    boxes.push(cb);
  }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const b of boxes) {
    if (b.x0 < x0) x0 = b.x0;
    if (b.y0 < y0) y0 = b.y0;
    if (b.x1 > x1) x1 = b.x1;
    if (b.y1 > y1) y1 = b.y1;
  }
  const marginLeft = analysis.lines.length ? Math.max(46, Math.round(analysis.unitH * 1.6)) : 28;
  const margin = Math.max(24, Math.round(analysis.unitH * 0.9));
  let left = Math.floor(x0 - marginLeft);
  let top = Math.floor(y0 - margin);
  let right = Math.ceil(x1 + margin);
  let bottom = Math.ceil(y1 + margin);
  if (note.layout !== 'canvas') {
    left = Math.max(0, left);
    top = Math.max(0, top);
    right = Math.min(F.PAGE_W, right);
    bottom = Math.min(F.PAGE_H, bottom);
  }
  return [left, top, Math.max(40, right - left), Math.max(40, bottom - top)];
}

function parseRecognitionReply(raw, analysis) {
  const text = String(raw || '').trim();
  if (!text) return { lines: [], text: '', sentences: [], todos: [], diagrams: [], summary: '' };

  // 1. Try direct JSON or fenced JSON block or outermost { ... }.
  const candidates = [text];
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence && fence[1]) candidates.push(fence[1].trim());
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1));
  }

  for (const cand of candidates) {
    try {
      const obj = JSON.parse(cand);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const lines = Array.isArray(obj.lines)
          ? obj.lines.map(l => ({
              id: typeof l?.id === 'string' ? l.id.trim().toUpperCase() : '',
              text: String(l?.text || '').trim(),
              kind: typeof l?.kind === 'string' ? l.kind.trim().toLowerCase() : 'text',
              ...(Number.isFinite(Number(l?.confidence)) ? { confidence: Number(l.confidence) } : {}),
            }))
          : [];
        return {
          lines,
          text: typeof obj.text === 'string' ? obj.text.trim() : '',
          sentences: Array.isArray(obj.sentences) ? obj.sentences.map(s => String(s || '').trim()).filter(Boolean) : [],
          todos: Array.isArray(obj.todos) ? obj.todos.map(s => String(s || '').trim()).filter(Boolean) : [],
          diagrams: Array.isArray(obj.diagrams) ? obj.diagrams : [],
          summary: typeof obj.summary === 'string' ? obj.summary.trim() : '',
        };
      }
    } catch {}
  }

  // 2. Fallback: plain-text OCR response (e.g. local OCR bridge).
  const plainLines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const mappedLines = [];
  if (analysis && analysis.lines && analysis.lines.length) {
    if (plainLines.length === analysis.lines.length) {
      for (let i = 0; i < analysis.lines.length; i++) {
        mappedLines.push({ id: analysis.lines[i].id, text: plainLines[i], kind: 'text' });
      }
    } else if (analysis.lines.length === 1) {
      mappedLines.push({ id: analysis.lines[0].id, text: plainLines.join(' '), kind: 'text' });
    }
  }
  return {
    lines: mappedLines,
    text,
    sentences: [],
    todos: [],
    diagrams: [],
    summary: '',
  };
}

// Read a whole page or a selected subset of strokes on a page.
// `recognize` is an async callback: ({ imageBase64, mimeType, system, input, analysis, mode })
//   -> { raw, engine, model }
async function readNotePage(note, pageIndex, opts = {}) {
  const page = note && note.pages && note.pages[pageIndex];
  if (!page) throw Object.assign(new Error('No such page.'), { status: 404 });

  const mode = opts.mode === 'selection' || (Array.isArray(opts.strokeKeys) && opts.strokeKeys.length) || Array.isArray(opts.box)
    ? 'selection'
    : 'page';

  let workNote = note;
  let workPage = page;
  let analysis;

  if (mode === 'selection') {
    let pickedStrokes = [];
    if (Array.isArray(opts.strokeKeys) && opts.strokeKeys.length) {
      const want = new Set(opts.strokeKeys.map(String));
      pickedStrokes = page.strokes.filter(s => want.has(F.strokeKey(s, pageIndex)));
    } else if (Array.isArray(opts.box) && opts.box.length === 4 && opts.box.every(Number.isFinite)) {
      const [bx, by, bw, bh] = opts.box;
      const rx1 = bx + bw, ry1 = by + bh;
      pickedStrokes = page.strokes.filter(s => {
        const b = F.bounds(s);
        return b.x0 <= rx1 && b.x1 >= bx && b.y0 <= ry1 && b.y1 >= by;
      });
    } else {
      pickedStrokes = page.strokes.slice();
    }
    workPage = { strokes: pickedStrokes, texts: [], extra: [], text: '', semantics: null };
    workNote = { ...note, pages: note.pages.map((p, i) => (i === pageIndex ? workPage : p)) };
    analysis = S.analyzePage(workPage, { pageIndex, treatAllAsWriting: true });
    analysis.fingerprint = S.strokesFingerprint(pickedStrokes, pageIndex);
  } else {
    analysis = S.analyzePage(page, { pageIndex });
  }

  // Fast deterministic path when there is no handwriting or drawing to inspect visually.
  if (!analysis.lines.length && !analysis.drawings.length) {
    const built = S.buildSemantics(analysis, { lines: [], text: '' }, {
      engine: 'deterministic',
      model: '',
      updatedAt: Date.now(),
    });
    return {
      mode,
      page: pageIndex,
      text: built.plainText,
      semantics: built.semantics,
      engine: 'deterministic',
      model: '',
      layout: {
        lines: analysis.lines.length,
        words: 0,
        drawings: 0,
        blocks: analysis.blocks.length,
      },
    };
  }

  if (typeof opts.recognize !== 'function') {
    throw Object.assign(new Error('No handwriting recognition engine is configured.'), { status: 503 });
  }

  const crop = readingCrop(workNote, workPage, analysis);
  const showMarkers = analysis.lines.length > 0 && (mode === 'page' || analysis.lines.length > 1);
  const rendered = await pictures.picture(workNote, pageIndex, {
    box: crop || undefined,
    labels: false,
    lineMarkers: showMarkers ? analysis.lines : null,
    maxPx: mode === 'selection' ? 1600 : 1400,
  });

  const prompt = buildReadPrompt(analysis, { mode });
  const reply = await opts.recognize({
    imageBase64: rendered.image,
    mimeType: 'image/png',
    system: SYSTEM_PROMPT,
    input: prompt,
    analysis,
    mode,
  });

  const parsed = parseRecognitionReply(reply && reply.raw, analysis);
  const built = S.buildSemantics(analysis, parsed, {
    engine: (reply && reply.engine) || 'vision',
    model: (reply && reply.model) || '',
    updatedAt: Date.now(),
  });

  return {
    mode,
    page: pageIndex,
    text: built.plainText,
    semantics: built.semantics,
    engine: built.semantics.engine,
    model: built.semantics.model || '',
    layout: {
      lines: analysis.lines.length,
      words: analysis.lines.reduce((n, l) => n + l.words.length, 0),
      drawings: analysis.drawings.length,
      blocks: analysis.blocks.length,
    },
  };
}

module.exports = {
  SYSTEM_PROMPT,
  buildReadPrompt,
  readingCrop,
  parseRecognitionReply,
  readNotePage,
};
