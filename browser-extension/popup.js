// popup.js — the extension's button. Opened (a click, or Alt+Shift+S), it
// saves the page you are on at once: one action. Then it says where it was
// filed, and lets you change that or mark it read, while you look.
import * as C from './chattering.js';

const main = document.getElementById('main');
const who = document.getElementById('who');
const h = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let pollTimer = null;

async function start() {
  const s = await C.state();
  if (s.pairing) return showLinking(s);
  if (!C.linked(s)) return showLink(s);
  who.textContent = s.person ? s.person.name : '';
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return show('<p class="bad">No page to save here.</p>');
  show(`<h1>${h(tab.title || tab.url)}</h1><p class="dim">Saving…</p>`);
  try {
    const out = await C.save(tab);
    showSaved(s, out);
    // The projects may have changed in Chattering meanwhile: refreshed behind.
    if (!s.person || Date.now() - (s.person.at || 0) > 5 * 60 * 1000) C.refreshPerson().catch(() => {});
  } catch (e) {
    if (e.unlinked) return showLink(await C.state(), e.message);
    if (e.needsFileAccess) return showFileAccess(s, tab);
    show(`<h1>${h(tab.title || tab.url)}</h1><p class="bad">Not saved: ${h(e.message)}</p>`, footer(s));
  }
}

function show(html, foot = '') { main.innerHTML = html; document.querySelector('footer')?.remove(); if (foot) main.insertAdjacentHTML('afterend', foot); wireFooter(); }
function footer(s, id) {
  return `<footer><a href="${h((s.app || s.server) + '/#' + (id ? 'reading=' + encodeURIComponent(id) : 'reading'))}" target="_blank" id="openList">${id ? 'Open it in Chattering' : 'Your reading list'}</a><button type="button" class="link" id="unlink" title="Forget the link to ${h(s.server)}">unlink</button></footer>`;
}
function wireFooter() {
  const u = document.getElementById('unlink');
  if (u) u.onclick = async () => { await C.unlink(); showLink(await C.state(), 'Unlinked.'); };
}

// A PDF opened from this computer: the browser lets an extension read files
// only once its person says so, in the extension's own settings.
function showFileAccess(s, tab) {
  show(`<h1>${h(tab.title || 'This PDF')}</h1>
    <p>This PDF is a file on this computer. To save files like it, turn on <b>Allow access to file URLs</b> for Chattering, once.</p>
    <div class="row"><button type="button" class="primary" id="openSettings">Open the setting</button></div>
    <p class="dim">Then click the Chattering button again. Chattering reads a file only when you save it.</p>`, footer(s));
  document.getElementById('openSettings').onclick = () => chrome.tabs.create({ url: 'chrome://extensions/?id=' + chrome.runtime.id });
}

// ---- linking ----
async function showLink(s, note = '') {
  who.textContent = '';
  // Downloaded from a Chattering: its addresses are known; the first is filled in.
  const known = await C.shipped();
  const others = known.addresses.filter(a => a !== (s.server || known.server));
  show(`<h1>Link this browser to your Chattering</h1>
    ${note ? `<p class="bad">${h(note)}</p>` : ''}
    <p class="dim">Its address, as this computer reaches it${known.server ? '' : ' (for example https://yourcomputer.your-tailnet.ts.net)'}.</p>
    <form id="link"><input type="url" id="server" placeholder="https://…" value="${h(s.server || known.server)}" required list="known">
    <datalist id="known">${known.addresses.map(a => `<option value="${h(a)}">`).join('')}</datalist>
    ${others.length ? `<p class="dim">Also: ${others.map(a => `<button type="button" class="chip maybe" data-addr="${h(a)}">${h(a.replace(/^https?:\/\//, ''))}</button>`).join(' ')}</p>` : ''}
    <div class="row"><button class="primary" type="submit">Link</button></div></form>
    <p class="dim">Chattering shows a code to approve. Linked, this browser can only save pages to your reading list.</p>`);
  const form = document.getElementById('link');
  form.onsubmit = async e => {
    e.preventDefault();
    try { await C.startLinking(document.getElementById('server').value); showLinking(await C.state()); }
    catch (err) { showLink(s, err.message); }
  };
  for (const b of main.querySelectorAll('[data-addr]')) b.onclick = () => { document.getElementById('server').value = b.dataset.addr; };
  document.getElementById('server').focus();
}
function showLinking(s) {
  const p = s.pairing;
  show(`<h1>Approve this code in Chattering</h1>
    <div class="code">${h(p.code)}</div>
    <p class="dim">A tab with your reading list opened at ${h(p.app || p.server)}: check the code there and press <i>link it</i>. This waits for it.</p>
    <div class="row"><button type="button" id="reopen">Open that page again</button><button type="button" id="cancel">Cancel</button></div>
    <p id="pstate" class="dim"></p>`);
  document.getElementById('reopen').onclick = () => chrome.tabs.create({ url: (p.app || p.server) + '/#browser-connect=' + encodeURIComponent(p.code) });
  document.getElementById('cancel').onclick = async () => { clearTimeout(pollTimer); await C.cancelLinking(); showLink(await C.state()); };
  const tick = async () => {
    let st;
    try { st = await C.pollLinking(); } catch (e) { document.getElementById('pstate').textContent = e.message; pollTimer = setTimeout(tick, 4000); return; }
    if (st === 'linked') { const now = await C.state(); who.textContent = now.person ? now.person.name : ''; show(`<p class="ok">Linked to ${h(now.server)}.</p><p>Click the button again (or press Alt+Shift+S) on any page to save it to your reading list.</p>`, footer(now)); return; }
    if (st === 'expired' || st === 'denied') return showLink(await C.state(), st === 'denied' ? 'The code was refused in Chattering.' : 'The code expired: ask for a new one.');
    pollTimer = setTimeout(tick, 2000);
  };
  tick();
}

// ---- saved ----
async function showSaved(s, out) {
  const it = out.item;
  const fileOk = out.wantsPdf ? await chrome.extension.isAllowedFileSchemeAccess() : true;
  const projects = (s.person && s.person.projects) || [];
  const label = name => (projects.find(p => p.name === name) || {}).title || name;
  let chosen = new Set(it.projects || []);
  const paint = () => {
    const sugg = (out.suggestions || it.suggested || []).filter(x => x.score >= 0.5 && !chosen.has(x.project)).slice(0, 3);
    const where = chosen.size
      ? [...chosen].map(p => `<span class="chip">${h(label(p))}</span>`).join(' ')
      : `<span class="dim">In your inbox.</span>${sugg.length ? ` For ${sugg.map(x => `<button type="button" class="chip maybe" data-take="${h(x.project)}">${h(label(x.project))}?</button>`).join(' ')}` : ''}`;
    const what = it.kind === 'pdf' || out.pdf ? 'The PDF is saved.' : it.kind === 'article' ? 'The article is saved.'
      : out.wantsPdf ? '' : 'Its address is saved; Chattering fetches the page.';
    // This site gives its PDF only to the browser's own page loads: the
    // person downloads it, and the download is attached (background.js).
    const need = out.wantsPdf ? `<p class="need"><b>One more step for this one.</b> This site does not let anything but your browser fetch the PDF. Press the <b>download</b> button of the PDF viewer (or Ctrl+S) in the next ten minutes: the file is attached here by itself.${fileOk ? '' : ' First, <button type="button" class="link" id="needFile">allow Chattering to read files</button>.'}</p>` : '';
    show(`<p class="ok">${out.again ? 'Already on your reading list' : 'Saved'}</p>
      <h1>${h(it.title)}</h1>
      <p class="dim">${h(what)}${out.pdfProblem ? ' <span class="bad">The PDF could not be kept: ' + h(out.pdfProblem) + '</span>' : ''}</p>
      ${need}
      <div class="row">${where}</div>
      <div class="row"><button type="button" id="pick">${chosen.size ? 'Change projects' : 'Choose projects'}</button><button type="button" id="done">${it.state === 'done' ? 'Read: yes' : 'Mark read'}</button></div>
      <div id="picker"></div>`, footer(s, it.id));
    const nf = document.getElementById('needFile');
    if (nf) nf.onclick = () => chrome.tabs.create({ url: 'chrome://extensions/?id=' + chrome.runtime.id });
    for (const b of main.querySelectorAll('[data-take]')) b.onclick = async () => { chosen = new Set([b.dataset.take]); await apply(); };
    document.getElementById('pick').onclick = picker;
    document.getElementById('done').onclick = async () => { try { const r = await C.setDone(it.id, it.state !== 'done'); it.state = r.item.state; paint(); } catch (e) { alert(e.message); } };
  };
  const apply = async () => {
    try { const r = await C.setProjects(it.id, [...chosen]); it.projects = r.item.projects; chosen = new Set(it.projects); } catch (e) { alert(e.message); }
    paint();
  };
  const picker = () => {
    const box = document.getElementById('picker');
    const list = () => {
      const f = (box.querySelector('input')?.value || '').toLowerCase();
      return projects.filter(p => !f || p.name.toLowerCase().includes(f) || String(p.title || '').toLowerCase().includes(f)).slice(0, 80)
        .map(p => `<label><input type="checkbox" value="${h(p.name)}"${chosen.has(p.name) ? ' checked' : ''}> ${h(p.title || p.name)}</label>`).join('') || '<p class="dim">No project by that name.</p>';
    };
    box.innerHTML = `<input type="search" placeholder="Find a project"><div class="picker">${list()}</div><div class="row"><button type="button" class="primary" id="ok">Done</button></div>`;
    const input = box.querySelector('input');
    input.oninput = () => { box.querySelector('.picker').innerHTML = list(); };
    box.querySelector('.picker').onchange = e => { if (e.target.checked) chosen.add(e.target.value); else chosen.delete(e.target.value); };
    box.querySelector('#ok').onclick = apply;
    input.focus();
  };
  paint();
}

start().catch(e => show(`<p class="bad">${h(e.message)}</p>`));
