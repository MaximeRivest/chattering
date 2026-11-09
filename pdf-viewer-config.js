// Bootstrap the pinned, otherwise unmodified Mozilla viewer with a read-only,
// embedded policy before PDFViewerApplication.run reads its preferences.
// A paper on the reading list (design/111) opens with marking on (`mark`:
// where its marked copy is saved): the viewer's own highlighter, pen, text
// and stamp tools, kept as real PDF annotations in a copy of the paper, so
// any PDF reader shows them; the original stays as it was saved.
const PDF_ROOT = '/vendor/pdfjs/6.3.289';
const notify = data => parent.postMessage({ type: 'chattering:pdf', ...data }, location.origin);
let documentLoadError = false;
// The stock viewer reports documenterror and then rethrows the loading promise.
// Our outer viewer already presents that expected failure with recovery actions.
window.addEventListener('unhandledrejection', event => {
  if (documentLoadError && ['InvalidPDFException', 'ResponseException', 'PasswordException'].includes(event.reason?.name)) event.preventDefault();
});
const configure = event => {
  if (event.detail?.source !== window) return;
  parent.document.removeEventListener('webviewerloaded', configure);
  const options = window.PDFViewerApplicationOptions;
  const query = new URLSearchParams(location.search);
  const eink = query.get('eink') === '1';
  const marking = !!query.get('mark');
  const touch = matchMedia('(pointer: coarse)').matches || innerWidth < 700;
  options.setAll({
    disablePreferences: true, disableHistory: true, defaultUrl: '',
    enableScripting: false, enableXfa: false, annotationEditorMode: marking ? 0 : -1, annotationMode: marking ? 2 : 1,
    enableHighlightFloatingButton: marking,
    enableAltTextModelDownload: false, enableGuessAltText: false,
    enableSignatureEditor: false, enableComment: false, enableWebGPU: false,
    externalLinkTarget: 2, externalLinkRel: 'noopener noreferrer nofollow',
    disableAutoFetch: true, disableStream: true, defaultZoomValue: 'page-width',
    maxCanvasPixels: touch ? 8 * 1024 * 1024 : 16 * 1024 * 1024,
    toolbarDensity: touch ? 2 : 0, viewerCssTheme: eink ? 1 : 0,
  });
  if (eink) document.documentElement.dataset.eink = 'true';
  window.PDFViewerApplication.initializedPromise.then(() => {
    const app = window.PDFViewerApplication;
    // The page the reader was on last time (the host remembers it per file).
    const start = Number(new URLSearchParams(location.search).get('page')) || 0;
    app.eventBus.on('pagesinit', () => {
      if (start > 1 && start <= app.pdfDocument.numPages) app.page = start;
      notify({ pages: app.pdfDocument.numPages });
    });
    app.eventBus.on('pagechanging', event => notify({ page: event.pageNumber }));
    if (marking) keepMarks(app, query.get('mark'), query.get('summary'));
    app.eventBus.on('documenterror', () => {
      documentLoadError = true;
      notify({ error: 'This PDF could not be opened. It may be damaged, unavailable, or use an unsupported feature. Try Reload or Download.' });
    });
  });
};
parent.document.addEventListener('webviewerloaded', configure);

// The marks, kept: a moment after the person stops marking (and when the
// page hides), the paper with its annotations is saved whole (pdf.js
// saveDocument) to `saveUrl`, then what the marks say (the highlighted
// words, the notes, where there is pen) to `summaryUrl`, for agents.
// The annotation store's hash says whether anything changed since the last
// save; nothing is sent otherwise.
function keepMarks(app, saveUrl, summaryUrl) {
  let timer = null, saving = null, savedHash = null, again = false;
  const changed = () => {
    const storage = app.pdfDocument?.annotationStorage;
    if (!storage || !storage.size) return false;
    const { hash } = storage.serializable;
    return hash !== savedHash;
  };
  const save = async () => {
    clearTimeout(timer); timer = null;
    if (saving) { again = true; return saving; }
    if (!changed()) return;
    const storage = app.pdfDocument.annotationStorage;
    const hash = storage.serializable.hash;
    notify({ marks: 'saving' });
    saving = (async () => {
      try {
        const data = await app.pdfDocument.saveDocument();
        const res = await fetch(saveUrl, { method: 'PUT', body: data, headers: { 'Content-Type': 'application/pdf' } });
        if (!res.ok) throw Error((await res.json().catch(() => ({}))).error || 'the marks could not be saved (' + res.status + ')');
        savedHash = hash;
        storage.resetModified();
        notify({ marks: 'saved' });
        if (summaryUrl) summarize(data).then(list => fetch(summaryUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ op: { pdf: list } }) }))
          .catch(e => notify({ marks: 'saved', note: 'the list of marks could not be made: ' + (e && e.message) }));
      } catch (e) { notify({ marks: 'failed', error: String(e.message || e) }); }
    })().finally(() => { saving = null; if (again) { again = false; soon(); } });
    return saving;
  };
  const soon = () => { clearTimeout(timer); timer = setTimeout(save, 1500); };
  const poke = () => { if (changed()) soon(); };
  app.eventBus.on('annotationeditorstateschanged', poke);
  app.eventBus.on('switchannotationeditormode', () => setTimeout(poke, 50));
  for (const type of ['pointerup', 'keyup', 'input', 'change']) document.addEventListener(type, () => setTimeout(poke, 50), true);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') save(); });
  window.addEventListener('pagehide', () => { save(); });
  window.addEventListener('message', event => { if (event.origin === location.origin && event.source === parent && event.data?.type === 'chattering:pdf-save') save(); });
}
// What a marked paper's marks say, page by page: the words under each
// highlight (the page's text whose box lies inside the highlight's quads),
// each note's text, and where the pen wrote.
async function summarize(data) {
  const lib = globalThis.pdfjsLib;
  if (!lib) return [];
  const task = lib.getDocument({ data: data.slice(), isEvalSupported: false, enableXfa: false });
  const doc = await task.promise;
  const out = [];
  try {
    for (let n = 1; n <= doc.numPages && out.length < 2000; n++) {
      const page = await doc.getPage(n);
      const annots = (await page.getAnnotations({ intent: 'display' })).filter(a => ['Highlight', 'Underline', 'StrikeOut', 'Squiggly', 'Ink', 'FreeText', 'Text', 'Stamp'].includes(a.subtype));
      if (!annots.length) continue;
      let items = null;
      for (const a of annots) {
        const note = String(a.contentsObj?.str || a.contents || '').trim();
        if (a.subtype === 'Ink') { out.push({ page: n, kind: 'ink', text: '', note }); continue; }
        if (a.subtype === 'FreeText') { out.push({ page: n, kind: 'text', text: '', note }); continue; }
        if (a.subtype === 'Text') { out.push({ page: n, kind: 'note', text: '', note }); continue; }
        if (a.subtype === 'Stamp') { out.push({ page: n, kind: 'stamp', text: '', note }); continue; }
        items ||= (await page.getTextContent()).items;
        const quads = [];
        const q = a.quadPoints || [];
        for (let i = 0; i + 7 < q.length; i += 8) {
          const xs = [q[i], q[i + 2], q[i + 4], q[i + 6]], ys = [q[i + 1], q[i + 3], q[i + 5], q[i + 7]];
          quads.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
        }
        if (!quads.length && a.rect) quads.push(a.rect);
        const words = [];
        for (const it of items) {
          if (!it.str || !it.transform) continue;
          const x = it.transform[4], y = it.transform[5], w = it.width || 0, h = it.height || Math.abs(it.transform[3]) || 0;
          const cx = x + w / 2, cy = y + h / 2;
          if (quads.some(([x0, y0, x1, y1]) => cx >= x0 - 1 && cx <= x1 + 1 && cy >= y0 - 2 && cy <= y1 + 2)) words.push(it.str);
          else if (quads.some(([x0, y0, x1, y1]) => y + h / 2 >= y0 - 2 && y + h / 2 <= y1 + 2 && x < x1 && x + w > x0)) {
            // A run of text only partly under the highlight: the part inside.
            const [x0, , x1] = quads.find(([qx0, qy0, qx1, qy1]) => y + h / 2 >= qy0 - 2 && y + h / 2 <= qy1 + 2 && x < qx1 && x + w > qx0);
            const per = w / Math.max(1, it.str.length);
            const from = Math.max(0, Math.round((x0 - x) / per)), to = Math.min(it.str.length, Math.round((x1 - x) / per));
            if (to > from) words.push(it.str.slice(from, to));
          }
        }
        const kind = a.subtype === 'Highlight' ? 'highlight' : a.subtype === 'StrikeOut' ? 'strike' : 'underline';
        out.push({ page: n, kind, text: words.join(' ').replace(/\s+/g, ' ').trim(), note });
      }
      page.cleanup();
    }
  } finally { task.destroy(); }
  return out;
}
// This is a viewer for the selected server file, not a second file picker.
for (const type of ['drop', 'dragover']) document.addEventListener(type, event => { event.preventDefault(); event.stopImmediatePropagation(); }, true);
document.addEventListener('click', event => {
  if (event.target.closest?.('#downloadButton, #secondaryDownload') && parent.document.getElementById('mediaDownload')) {
    event.preventDefault(); event.stopImmediatePropagation(); parent.document.getElementById('mediaDownload').click(); return;
  }
  const link = event.target.closest?.('a[href]');
  if (link && parent.ChatteringApp?.openExternal && /^(https?:|mailto:|tel:)/.test(link.href) && !link.href.startsWith(location.href.split('#')[0] + '#')) {
    event.preventDefault(); event.stopImmediatePropagation(); parent.ChatteringApp.openExternal(link.href);
  }
}, true);
document.addEventListener('keydown', event => {
  // Alt+P keeps the file open in the side list, as it does outside the reader.
  if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.code === 'KeyP' && !event.repeat && parent.OpenFiles) {
    event.preventDefault(); event.stopImmediatePropagation(); parent.OpenFiles.toggleCurrent(); return;
  }
  if (!(event.ctrlKey || event.metaKey)) return;
  const key = event.key.toLowerCase();
  if (key === 'o') { event.preventDefault(); event.stopImmediatePropagation(); }
  if (key === 's' && parent.document.getElementById('mediaDownload')) {
    event.preventDefault(); event.stopImmediatePropagation(); parent.document.getElementById('mediaDownload').click();
  }
}, true);
try { await import(PDF_ROOT + '/web/viewer.mjs'); }
catch {
  parent.document.removeEventListener('webviewerloaded', configure);
  notify({ error: 'The PDF reader could not start. Try Reload; if that does not help, update your browser or download the file.' });
}
