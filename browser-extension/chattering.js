// chattering.js — what the extension does, shared by its button (popup.js)
// and its menus (background.js): being linked to a person's Chattering, and
// saving a page to their reading list (Chattering design/111).
//
// What it asks of the browser, and why:
//   - activeTab + scripting: read the page you are on, only when you click
//     the button, press its key or use its menu (nothing runs on any page
//     otherwise);
//   - the Chattering address you give it (asked when you link it): to send
//     what you save there;
//   - all sites, only if you allow it (optional): to fetch a paper's PDF that
//     sits on another site than its page, with your sign-ins;
//   - files on this computer, only if you turn on "Allow access to file
//     URLs" for it (off by default): to save a PDF you opened from a folder;
//   - downloads: when a site will not give its PDF to an extension (some
//     publishers answer only the browser's own page loads), the PDF you
//     download right after saving is attached to what you saved.
// It keeps one secret: the link to your Chattering, which can only save to
// your reading list. Unlink it there (Reading → Save from your browser).

export const MAX_PDF = 200 * 1024 * 1024;
const MAX_INLINE_IMAGES = 15 * 1024 * 1024;

// ---- the link -----------------------------------------------------------------
export async function state() {
  const s = await chrome.storage.local.get(['server', 'app', 'credential', 'person', 'pairing']);
  // server: where saves go; app: where the person opens Chattering to read.
  return { server: s.server || '', app: s.app || s.server || '', credential: s.credential || '', person: s.person || null, pairing: s.pairing || null };
}
export const linked = s => !!(s.server && s.credential);
/** The addresses of the Chattering this copy was downloaded from (server.json), if any. */
export async function shipped() {
  try { const d = await (await fetch(chrome.runtime.getURL('server.json'))).json(); return { server: String(d.server || ''), addresses: Array.isArray(d.addresses) ? d.addresses.map(String) : [] }; }
  catch { return { server: '', addresses: [] }; }
}

export function normalizeServer(input) {
  let s = String(input || '').trim();
  if (!s) throw new Error('Give the address of your Chattering.');
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch { throw new Error('That is not a web address.'); }
  return u.origin;
}
async function browserName() {
  const brands = (navigator.userAgentData && navigator.userAgentData.brands) || [];
  const pick = brands.map(b => b.brand).find(b => !/not.a.brand|chromium/i.test(b)) || (brands.some(b => /chromium/i.test(b.brand)) ? 'Chromium' : 'Browser');
  let os = '';
  try { os = (await chrome.runtime.getPlatformInfo()).os; } catch {}
  const osName = { linux: 'Linux', mac: 'macOS', win: 'Windows', cros: 'ChromeOS', android: 'Android' }[os] || os;
  return { name: `${pick}${osName ? ' on ' + osName : ''}`, os: osName };
}

async function call(server, path, { method = 'GET', body = null, credential = null, type = 'application/json' } = {}) {
  const headers = {};
  if (credential) headers.Authorization = 'Bearer ' + credential;
  if (body != null) headers['Content-Type'] = type;
  let res;
  try {
    res = await fetch(server + path, { method, headers, body: body == null ? undefined : type === 'application/json' ? JSON.stringify(body) : body, credentials: 'omit', cache: 'no-store' });
  } catch {
    throw new Error(`Chattering at ${server} did not answer. Is it running, and is this computer on its network?`);
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.code === 'unlinked') {
    await chrome.storage.local.remove(['credential', 'person']);
    throw Object.assign(new Error('This browser was unlinked from Chattering. Link it again.'), { unlinked: true });
  }
  if (!res.ok) throw new Error(data.error || `Chattering answered ${res.status}.`);
  return data;
}

/** Start linking: a code to approve in Chattering. Opens the page that approves it. */
export async function startLinking(serverInput) {
  const server = normalizeServer(serverInput);
  // An extension downloaded from this Chattering may reach it already (its
  // addresses are in the manifest): nothing to ask then.
  const origins = [server + '/*'];
  const granted = await chrome.permissions.contains({ origins }) || await chrome.permissions.request({ origins });
  if (!granted) throw new Error('The extension needs to reach ' + server + ' to save there.');
  const who = await browserName();
  const out = await call(server, '/api/browser/pair', { method: 'POST', body: { name: who.name, os: who.os } });
  // Where the person opens Chattering signed in: the address it names, else this one.
  const app = /^https?:\/\//i.test(out.app || '') ? new URL(out.app).origin : server;
  const pairing = { server, app, pairing: out.pairing, code: out.code, until: Date.now() + (out.expiresIn || 600) * 1000 };
  await chrome.storage.local.set({ server, app, pairing });
  await chrome.tabs.create({ url: app + '/#browser-connect=' + encodeURIComponent(out.code) });
  return pairing;
}
/** Is the code approved yet? Once it is, the link is kept. → 'linked' | 'waiting' | 'expired' | 'denied' */
export async function pollLinking() {
  const s = await state();
  const p = s.pairing;
  if (!p) return linked(s) ? 'linked' : 'none';
  if (Date.now() > p.until) { await chrome.storage.local.remove('pairing'); return 'expired'; }
  const out = await call(p.server, '/api/browser/pair/poll', { method: 'POST', body: { pairing: p.pairing } });
  if (out.state === 'linked') {
    await chrome.storage.local.set({ server: p.server, credential: out.credential });
    await chrome.storage.local.remove('pairing');
    await refreshPerson();
    return 'linked';
  }
  if (out.state === 'expired' || out.state === 'denied') { await chrome.storage.local.remove('pairing'); return out.state; }
  return 'waiting';
}
export async function cancelLinking() { await chrome.storage.local.remove('pairing'); }
export async function refreshPerson() {
  const s = await state();
  const out = await call(s.server, '/api/browser/device', { credential: s.credential });
  await chrome.storage.local.set({ person: { ...out.person, projects: out.projects, at: Date.now() }, ...(/^https?:\/\//i.test(out.app || '') ? { app: new URL(out.app).origin } : {}) });
  return out;
}
export async function unlink() {
  const s = await state();
  try { if (linked(s)) await call(s.server, '/api/browser/device', { method: 'DELETE', credential: s.credential }); } catch {}
  await chrome.storage.local.remove(['credential', 'person', 'pairing']);
}

// ---- reading the page ---------------------------------------------------------------
// Runs in the page (scripting.executeScript, after vendor/Readability.js):
// what the page says it is, its article, the words selected, and its PDF
// when the page is one or names one (citation_pdf_url, the tag every
// publisher writes), fetched here with the page's own sign-in.
function readPage(limits) {
  const meta = {};
  const all = name => [...document.querySelectorAll(`meta[name="${name}" i], meta[property="${name}" i]`)].map(m => (m.getAttribute('content') || '').trim()).filter(Boolean);
  const one = (...names) => { for (const n of names) { const v = all(n)[0]; if (v) return v; } return null; };
  meta.title = one('citation_title', 'dc.title', 'og:title', 'twitter:title') || document.title || null;
  meta.authors = all('citation_author').length ? all('citation_author') : all('dc.creator');
  meta.doi = one('citation_doi', 'dc.identifier', 'prism.doi', 'bepress_citation_doi');
  meta.pdfUrl = one('citation_pdf_url');
  meta.venue = one('citation_journal_title', 'citation_conference_title', 'prism.publicationname');
  meta.published = one('citation_publication_date', 'citation_date', 'citation_online_date', 'dc.date', 'article:published_time');
  meta.site = one('og:site_name');
  meta.abstract = one('citation_abstract', 'dc.description');
  meta.excerpt = one('description', 'og:description');
  meta.lang = document.documentElement.lang || null;
  if (meta.pdfUrl) { try { meta.pdfUrl = new URL(meta.pdfUrl, location.href).href; } catch { meta.pdfUrl = null; } }
  const canonical = document.querySelector('link[rel="canonical"]');
  const url = (canonical && /^https?:/.test(canonical.href) && new URL(canonical.href).hostname === location.hostname) ? canonical.href : location.href;
  const selection = String(getSelection() || '').trim().slice(0, 4000);
  const isPdf = document.contentType === 'application/pdf';
  let article = null;
  if (!isPdf && typeof Readability === 'function') {
    try {
      const doc = document.cloneNode(true);
      const a = new Readability(doc, { charThreshold: 300 }).parse();
      if (a && a.content && (a.length || 0) > 400) article = { title: a.title, byline: a.byline, excerpt: a.excerpt, siteName: a.siteName, content: a.content, textContent: a.textContent, lang: a.lang, publishedTime: a.publishedTime };
    } catch {}
  }
  return { url, title: document.title, meta, article, selection, isPdf, limits };
}
// The article's pictures, as data the server can keep: the ones this page
// may read (its own site, or shared with it); the others the server fetches.
async function inlineImages(html, max) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  let used = 0;
  for (const img of doc.querySelectorAll('img[src]')) {
    const src = img.getAttribute('src');
    if (!/^https?:/i.test(src)) continue;
    try {
      const res = await fetch(src, { credentials: 'include', mode: 'cors' });
      if (!res.ok) continue;
      const blob = await res.blob();
      if (!/^image\/(png|jpeg|gif|webp|avif)$/.test(blob.type) || blob.size > 8 * 1024 * 1024 || used + blob.size > max) continue;
      used += blob.size;
      const data = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(blob); });
      img.setAttribute('src', data);
    } catch {}
  }
  return doc.body.innerHTML;
}
async function fetchInPage(url, max) {
  try {
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    if (buf.byteLength > max) return null;
    const bytes = new Uint8Array(buf);
    if (String.fromCharCode(...bytes.slice(0, 5)) !== '%PDF-') return null;
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  } catch { return null; }
}

// A file opened from this computer (file:///…/paper.pdf).
const isFileUrl = u => /^file:\/\//i.test(String(u || ''));
// A PDF's name as a title: "Smith-2020_deep-learning.pdf" → "Smith 2020 deep learning".
const titleFromName = name => String(name || '').replace(/\.pdf$/i, '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
async function localPdf(tab) {
  if (!(await chrome.extension.isAllowedFileSchemeAccess())) {
    throw Object.assign(new Error('To save a PDF opened from this computer, turn on “Allow access to file URLs” for Chattering, once.'), { needsFileAccess: true });
  }
  let bytes;
  try { bytes = new Uint8Array(await (await fetch(tab.url)).arrayBuffer()); }
  catch { throw new Error('This file could not be read.'); }
  if (bytes.length > MAX_PDF) throw new Error('This PDF is larger than 200 MB.');
  if (String.fromCharCode(...bytes.slice(0, 5)) !== '%PDF-') throw new Error('Of the files on this computer, only PDFs can be saved.');
  let name = '';
  try { name = decodeURIComponent(new URL(tab.url).pathname.split('/').pop() || ''); } catch {}
  // The viewer's title is the PDF's own when it has one, else the file's name.
  const shown = String(tab.title || '').trim();
  const title = shown && shown !== name ? shown : titleFromName(name);
  return { page: { url: '', title, meta: {}, article: null, selection: '', isPdf: true, local: true, fileName: name }, pdf: bytes };
}

/** What the page in `tab` is: its words, and its PDF's bytes when there is one. */
export async function capture(tab) {
  if (isFileUrl(tab.url)) return localPdf(tab);
  let page;
  let scripted = true;
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['vendor/Readability.js'] }).catch(() => {});
    [{ result: page }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: readPage, args: [{ MAX_PDF }] });
  } catch {
    // A page the browser keeps scripts out of (its own pages, the store,
    // a PDF in some viewers): only its address and title.
    page = { url: tab.url, title: tab.title, meta: {}, article: null, selection: '', isPdf: /\.pdf(?:$|[?#])/i.test(tab.url || '') };
    scripted = false;
  }
  page = page || { url: tab.url, title: tab.title, meta: {}, article: null, selection: '', isPdf: false };
  if (!/^https?:/i.test(page.url || '')) throw new Error('Only web pages and PDFs can be saved (not this browser’s own pages).');
  let pdf = null;
  // A page the extension could not look into may be a PDF in the browser's
  // viewer whose address does not say so (arxiv.org/pdf/1706.03762): asked.
  if (!scripted && !page.isPdf) { pdf = await fetchPdf(tab.url, tab.url); if (pdf) page.isPdf = true; }
  const pdfUrl = pdf ? null : page.isPdf ? (tab.url || page.url) : page.meta && page.meta.pdfUrl;
  if (pdfUrl) {
    pdf = await fetchPdf(pdfUrl, tab.url);
    if (!pdf && !page.isPdf) {
      // From the page itself (same site, its cookies), when the extension may not reach it.
      try { const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: fetchInPage, args: [pdfUrl, MAX_PDF] }); if (result) pdf = Uint8Array.from(atob(result), c => c.charCodeAt(0)); } catch {}
    }
  }
  // A paper whose PDF we have: its page's article is only an abstract page.
  if (pdf && page.article && page.meta && (page.meta.doi || page.meta.pdfUrl)) page.article = null;
  if (page.article && page.article.content) {
    try {
      const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: inlineImages, args: [page.article.content, MAX_INLINE_IMAGES] });
      if (result) page.article.content = result;
    } catch {}
  }
  return { page, pdf };
}
// A PDF fetched by the extension with the browser's sign-ins: allowed for
// the tab's own site (activeTab), and any site if "all sites" is allowed.
async function fetchPdf(url, tabUrl = '') {
  try {
    // Only where the browser lets this extension read: the tab's own site
    // (granted by the click), or a site it was allowed (a refused request
    // would only leave an error in the browser's log).
    const origin = new URL(url).origin;
    const sameAsTab = !!tabUrl && new URL(tabUrl).origin === origin;
    if (!sameAsTab && !(await chrome.permissions.contains({ origins: [origin + '/*'] }))) return null;
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) return null;
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > MAX_PDF || String.fromCharCode(...buf.slice(0, 5)) !== '%PDF-') return null;
    return buf;
  } catch { return null; }
}

/** Save the page in `tab`. → the server's answer: { item, filed, suggestions, again }. */
export async function save(tab) {
  const s = await state();
  if (!linked(s)) throw Object.assign(new Error('Link this browser to your Chattering first.'), { unlinked: true });
  const { page, pdf } = await capture(tab);
  if (page.local) {
    // A PDF from this computer: it has no address; the file itself is sent.
    const out = await call(s.server, '/api/browser/device/upload?' + new URLSearchParams({ title: page.title }), { method: 'PUT', credential: s.credential, body: pdf, type: 'application/pdf' });
    out.pdf = true;
    return out;
  }
  const body = { url: page.url, title: page.title, meta: page.meta, article: page.isPdf ? null : page.article, selection: page.isPdf ? '' : page.selection };
  let out;
  if (pdf && (page.isPdf || !body.article)) {
    // The paper itself: its bytes, with what its page said about it.
    out = await call(s.server, '/api/browser/device/save', { method: 'POST', credential: s.credential, body: { ...body, article: null } });
    if (!out.item.files.pdf) {
      try { await call(s.server, '/api/browser/device/upload?' + new URLSearchParams({ id: out.item.id }), { method: 'PUT', credential: s.credential, body: pdf, type: 'application/pdf' }); out.pdf = true; }
      catch (e) { out.pdfProblem = e.message; }
    } else out.pdf = true;
  } else {
    out = await call(s.server, '/api/browser/device/save', { method: 'POST', credential: s.credential, body });
  }
  // A PDF in the browser's viewer whose file could not be had (the site
  // refuses everything but its own page loads): the one downloaded next is it.
  if (page.isPdf && !out.pdf && !out.item.files.pdf) { out.wantsPdf = true; await awaitDownload(out.item); }
  return out;
}
// ---- the PDF downloaded right after a save -------------------------------------
// Some sites give a PDF only to the browser's own page loads: the viewer shows
// it, and nothing else may fetch it again. The person then presses the
// viewer's download button; for ten minutes after a save that lacked its PDF,
// the next PDF downloaded is attached to that item (background.js listens).
const AWAIT_MS = 10 * 60 * 1000;
export async function awaitDownload(item) { await chrome.storage.local.set({ awaiting: { id: item.id, title: item.title, until: Date.now() + AWAIT_MS } }); }
export async function awaiting() {
  const { awaiting: a } = await chrome.storage.local.get('awaiting');
  if (a && Date.now() < a.until) return a;
  if (a) await chrome.storage.local.remove('awaiting');
  return null;
}
/** A download finished: if a saved item waits for its PDF and this is one, it is attached. → the item's title, or null. */
export async function attachDownload(download) {
  const a = await awaiting();
  if (!a || !download || !download.filename) return null;
  if (!/pdf/i.test(download.mime || '') && !/\.pdf$/i.test(download.filename)) return null;
  if (!(await chrome.extension.isAllowedFileSchemeAccess())) throw Object.assign(new Error('Turn on “Allow access to file URLs” for Chattering, then download the PDF again.'), { needsFileAccess: true });
  const url = 'file://' + download.filename.split('/').map(encodeURIComponent).join('/');
  const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
  if (bytes.length > MAX_PDF || String.fromCharCode(...bytes.slice(0, 5)) !== '%PDF-') return null;
  const s = await state();
  await call(s.server, '/api/browser/device/upload?' + new URLSearchParams({ id: a.id }), { method: 'PUT', credential: s.credential, body: bytes, type: 'application/pdf' });
  await chrome.storage.local.remove('awaiting');
  return a.title;
}

export async function setProjects(id, projects) {
  const s = await state();
  return call(s.server, '/api/browser/device/update', { method: 'POST', credential: s.credential, body: { id, projects } });
}
export async function setDone(id, done) {
  const s = await state();
  return call(s.server, '/api/browser/device/update', { method: 'POST', credential: s.credential, body: { id, state: done ? 'done' : 'unread' } });
}
/** Save a link (a menu on a link): its PDF when the extension can fetch it, else its address. */
export async function saveLink(url, title = '') {
  const s = await state();
  if (!linked(s)) throw Object.assign(new Error('Link this browser to your Chattering first.'), { unlinked: true });
  if (isFileUrl(url)) return save({ url, title });
  const pdf = /^https?:/i.test(url) ? await fetchPdf(url) : null;
  if (pdf) return call(s.server, '/api/browser/device/upload?' + new URLSearchParams({ url, title }), { method: 'PUT', credential: s.credential, body: pdf, type: 'application/pdf' });
  return call(s.server, '/api/browser/device/save', { method: 'POST', credential: s.credential, body: { url, title } });
}

// ---- Web Watchers (design/118): optional browser-side harvesting for Windows/Lilly ----
export async function fetchExtensionWatchers() {
  const s = await state();
  if (!linked(s)) return [];
  const d = await call(s.server, '/api/browser/device/signals/watchers', { credential: s.credential });
  return Array.isArray(d && d.watchers) ? d.watchers : [];
}

export async function ingestWatchedSignals(items) {
  const s = await state();
  if (!linked(s) || !Array.isArray(items) || !items.length) return { inserted: 0 };
  return call(s.server, '/api/browser/device/signals/ingest', { method: 'POST', credential: s.credential, body: { items } });
}

