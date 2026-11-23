'use strict';
// Settings → AI accounts, the part for what Pi does not sign in to itself
// (design/114): the other agents that answer beside Pi's models
// (Antigravity, Muse Code), each on its own sign-in, and Google Cloud
// without a key (Gemini on Vertex AI, on a Google sign-in).
//
// Every sign-in here is the program's own: it prints an address to open
// and, for some, takes a code typed back. The page shows what the program
// says, the address as a link, and a box for the code.
(function () {
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }).then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok && !j.error) j.error = 'request failed (' + r.status + ')'; return j; });
  const say = (text, bad) => (bad ? (typeof errToast === 'function' ? errToast : alert) : (typeof toast === 'function' ? toast : () => {}))(text);
  const UI = window.AgentAccountsUI = {};

  let host = null, agents = [], google = null, own = false, loaded = false;
  // The sign-in under way: { key, id, lines, partial, next, done, code, timer, takesCode, what }
  let signing = null;

  UI.mount = async el => {
    host = el;
    if (!loaded) host.innerHTML = '<div class="hint">asking the other agents who is signed in…</div>';
    await load();
  };
  UI.refresh = () => (host && host.isConnected && !signing ? load() : Promise.resolve());
  async function load(fresh = false) {
    try {
      const j = await (await fetch('/api/agent-accounts' + (fresh ? '?fresh=1' : ''))).json();
      if (j.error) { if (host) host.innerHTML = ''; return; } // not theirs to see (a household member, a guest)
      agents = j.agents || []; google = j.google || null; own = !!j.own; loaded = true;
    } catch { agents = []; }
    paint();
  }

  // ---- a sign-in under way ----
  const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;
  const urlOf = text => { const m = /https?:\/\/[^\s"'<>]+/.exec(text); return m ? m[0] : null; };
  function signHtml() {
    const s = signing;
    const text = [...s.lines, s.partial].join('\n').replace(ANSI, '');
    const url = urlOf(text);
    // What the program says, without the long address (it is the link).
    const shown = text.split('\n').map(l => l.trimEnd()).filter(l => l.trim() && !/^\s*https?:\/\//.test(l)).slice(-10).join('\n');
    return `<div class="aa-sign" data-aa-sign="${esc(s.key)}">
      ${url ? `<div><b>1.</b> Open <a href="${esc(url)}" target="_blank" rel="noopener">this sign-in page</a> and sign in with the account to use${s.what ? ' as ' + esc(s.what) : ''}. Check which account the page shows: a browser already signed in to another one signs in as that one.</div>` : s.done ? '' : '<div class="hint">starting…</div>'}
      ${url && s.takesCode && !s.done ? `<div><b>2.</b> Paste the code the page gives: <input type="text" class="aa-code" autocomplete="off" spellcheck="false"> <button type="button" class="primary aa-send">send</button></div>` : ''}
      ${url && !s.takesCode && !s.done ? '<div><b>2.</b> Approve it there. This page notices by itself.</div>' : ''}
      ${shown ? `<pre class="aa-said" aria-label="What the program says">${esc(shown)}</pre>` : ''}
      <div class="aa-foot"><span class="hint aa-state">${s.done ? (s.code === 0 ? 'done' : 'It ended without signing in' + (s.note ? ': ' + esc(s.note) : '.')) : s.note ? esc(s.note) : ''}</span>
        ${s.done ? `<button type="button" class="ghost aa-again">start again</button>` : ''} <button type="button" class="ghost aa-cancel">${s.done ? 'close' : 'cancel'}</button></div>
    </div>`;
  }
  async function startSign(key, body, { takesCode, what, note }) {
    stopSign();
    signing = { key, id: null, lines: [], partial: '', next: 0, done: false, code: null, takesCode, what, note: note || '', body };
    paint();
    const out = await post('/api/agent-accounts/login', body);
    if (!signing || signing.key !== key) return;
    if (out.error || !out.id) { signing = null; paint(); return say(out.error || 'the sign-in did not start', true); }
    signing.id = out.id;
    const poll = async () => {
      const s = signing;
      if (!s || s.id !== out.id) return;
      const r = await post('/api/agent-accounts/login/read', { id: s.id, from: s.next });
      if (signing !== s) return;
      if (r.error) { s.done = true; s.code = 1; s.note = r.error; paint(); return; }
      const changed = r.lines.length || r.partial !== s.partial || r.done;
      s.lines.push(...r.lines); s.lines = s.lines.slice(-200); s.partial = r.partial || ''; s.next = r.next;
      if (r.done) {
        s.done = true; s.code = r.code;
        if (r.code === 0) { signing = null; say('\u2713 signed in'); await load(true); if (typeof modelCatalog === 'function') modelCatalog(true).catch(() => {}); return; }
        paint(); return;
      }
      // Only what changed is painted: the code box keeps what is typed.
      if (changed) paintSign();
      s.timer = setTimeout(poll, 700);
    };
    poll();
  }
  function stopSign() {
    if (!signing) return;
    clearTimeout(signing.timer);
    if (signing.id && !signing.done) post('/api/agent-accounts/login/stop', { id: signing.id });
    signing = null;
  }
  function paintSign() {
    const box = host && host.querySelector('.aa-sign');
    if (!box || !signing) return paint();
    const typed = (box.querySelector('.aa-code') || {}).value || '', focused = document.activeElement && document.activeElement.classList.contains('aa-code');
    box.outerHTML = signHtml();
    bindSign(typed, focused);
  }
  function bindSign(typed = '', focus = true) {
    const box = host && host.querySelector('.aa-sign');
    if (!box || !signing) return;
    const input = box.querySelector('.aa-code');
    const send = async () => {
      const text = input.value.trim();
      if (!text) return input.focus();
      const out = await post('/api/agent-accounts/login/write', { id: signing.id, text });
      if (out.error) return say(out.error, true);
      input.value = ''; signing.note = 'sent; waiting for the program…'; paintSign();
    };
    if (input) {
      input.value = typed;
      if (focus) input.focus();
      input.onkeydown = e => { e.stopPropagation(); if (e.key === 'Enter') send(); };
      box.querySelector('.aa-send').onclick = send;
    }
    box.querySelector('.aa-cancel').onclick = () => { stopSign(); paint(); };
    const again = box.querySelector('.aa-again');
    if (again) again.onclick = () => { const s = signing; startSign(s.key, s.body, s); };
  }

  // ---- the page ----
  const AGENT_NOTE = {
    agy: 'Google\u2019s agent, on your Google plan. Its link is good for one minute: have the browser ready.',
    muse: 'Meta\u2019s agent, on your Meta plan.',
  };
  function agentRow(a) {
    const key = a.provider;
    const state = !a.installed ? 'not installed on this computer'
      : a.signedIn ? 'signed in' + (a.email ? ' as ' + esc(a.email) : '') + (a.plan ? ' \u00b7 ' + esc(a.plan) : '') + (a.models ? ' \u00b7 ' + a.models + ' model' + (a.models === 1 ? '' : 's') : a.error ? ' \u00b7 its models could not be listed: ' + esc(a.error) : '')
      : 'not signed in';
    const extra = a.account !== 'default';
    return `<div class="ca-row" data-aa="${esc(key)}">
      <div class="ca-main"><b>${esc(a.name)}</b>${extra ? '' : ' <span class="hint">(' + esc(AGENT_NOTE[a.harness] || '') + ')</span>'}
        <div class="hint">${state}${a.installed && a.signedIn && !a.wall ? ' \u00b7 can only be given full access here (\u201clook only\u201d needs Linux with bubblewrap)' : ''}</div></div>
      <div class="ca-actions">${a.installed ? `<button type="button" class="ghost" data-aa-login="${esc(key)}">${a.signedIn ? 'sign in again' : 'sign in'}</button>${a.signedIn ? `<button type="button" class="ghost" data-aa-logout="${esc(key)}">sign out</button>` : ''}` : ''}${extra ? `<button type="button" class="ghost" data-aa-remove="${esc(a.account)}">remove</button>` : ''}</div>
      ${signing && signing.key === key ? signHtml() : ''}
    </div>`;
  }
  function googleHtml() {
    if (!google) return '';
    const g = google, key = 'google';
    const state = g.connected ? 'connected: project ' + esc(g.project || '?') + ', ' + esc(g.location || '?') + (g.serviceAccount ? ', acting as ' + esc(g.serviceAccount) : '') + (g.models && g.models.length ? ' \u00b7 ' + g.models.length + ' models' : '')
      : g.signedIn ? 'signed in to Google; give the project below to connect' : 'not connected';
    return `<h3>Google Cloud, without a key</h3>
      <p class="hint">Gemini through a Google Cloud project (Vertex AI), on a Google sign-in instead of an API key: for an organisation that forbids keys. You sign in as yourself; Google gives this computer short-lived passes it renews. The models appear in the model menu under <b>google-vertex</b>.</p>
      <div class="ca-row" data-aa="${key}">
        <div class="ca-main"><b>Google Cloud</b><div class="hint">${state}</div></div>
        <div class="ca-actions"><button type="button" class="ghost" data-aa-google-login>${g.signedIn ? 'sign in again' : 'sign in to Google'}</button>${g.connected || g.signedIn ? '<button type="button" class="ghost" data-aa-google-off>disconnect</button>' : ''}</div>
        ${signing && signing.key === key ? signHtml() : ''}
        <div class="aa-google">
          <label>Project ID <input type="text" id="aaProject" value="${esc(g.project || '')}" placeholder="like quiver-514518" autocomplete="off" spellcheck="false"></label>
          <label>Place <input type="text" id="aaLocation" value="${esc(g.location || 'global')}" placeholder="global" autocomplete="off" spellcheck="false"></label>
          <label title="Optional. Calls are then made as this service account, with only what it may do (for one that can only ask models: nothing else). You need the right to act as it (Service Account Token Creator).">Act as a service account <input type="text" id="aaService" value="${esc(g.serviceAccount || '')}" placeholder="optional: name@project.iam.gserviceaccount.com" autocomplete="off" spellcheck="false"></label>
          ${g.gcloud ? '' : `<label title="Signing in from here needs Google's gcloud program on this computer. Without it: sign in on a computer that has it (gcloud auth application-default login) and give the file it leaves.">Credentials file <input type="text" id="aaFile" value="${esc(g.file || '')}" placeholder="/path/to/application_default_credentials.json" autocomplete="off" spellcheck="false"></label>`}
          <label class="aa-lane" title="Google serves a new or small customer\u2019s standard requests to Gemini 4 only when it has spare room; the rest are refused (\u201cResource exhausted\u201d). How much it serves first grows with what your organisation spent on Google\u2019s AI over 30 days. The priority lane is meant to be served at once, up to 10 million tokens a minute, for 1.8 times the price; a new account was refused there too (November 2026). Other Gemini models keep the standard lane."><input type="checkbox" id="aaPriority"${g.priority === true ? ' checked' : ''}> Gemini 4 through Google\u2019s priority lane: served first, costs 1.8\u00d7 (Neon: $5.40 instead of $3.00 per million tokens read, $27 instead of $15 written)</label>
          <div><button type="button" class="primary" id="aaConnect">${g.connected ? 'save and check' : 'connect'}</button> <span class="hint" id="aaGoogleState">${g.gcloud ? '' : 'Google\u2019s gcloud program is not on this computer: sign-in from here is not possible; a credentials file is.'}</span></div>
        </div>
      </div>`;
  }
  function paint() {
    if (!host || !loaded) return;
    const canAdd = agents.some(a => a.harness === 'agy' && a.installed && a.wall);
    host.innerHTML = `<h3>Other agents</h3>
      <p class="hint">Antigravity and Muse Code can answer beside Pi\u2019s models: pick them in the model menu, alone or with others, and each answers in its own program, on its own sign-in, in its own column. They are given the conversation so far as text and cannot stop to ask you anything; in the menu you choose whether they may only look or also change things.</p>
      ${agents.map(agentRow).join('') || '<div class="hint">Neither is installed here.</div>'}
      ${canAdd ? `<div class="ca-add"><input type="text" id="aaName" placeholder="another Antigravity sign-in, e.g. work" autocomplete="off" spellcheck="false" maxlength="31"> <button type="button" class="ghost" id="aaAdd">add a sign-in</button></div>
      <div class="set-help">Another Antigravity sign-in (a work Google account beside a personal one) keeps its own login and its own record of its answers. It answers from the model menu; Antigravity\u2019s own screen keeps using the first one.</div>` : ''}
      ${own ? '' : googleHtml()}`;
    host.querySelectorAll('[data-aa-login]').forEach(b => b.onclick = () => {
      const a = agents.find(x => x.provider === b.dataset.aaLogin);
      if (!a) return;
      startSign(a.provider, { harness: a.harness, account: a.account }, { takesCode: a.harness === 'agy', what: a.account !== 'default' ? '\u201c' + a.account + '\u201d' : '',
        note: a.harness === 'agy' && a.signedIn ? 'Antigravity is signed in already: to change the account, sign out first.' : '' });
    });
    host.querySelectorAll('[data-aa-logout]').forEach(b => b.onclick = async () => {
      const a = agents.find(x => x.provider === b.dataset.aaLogout);
      if (!a || !confirm('Sign ' + a.name + ' out on this computer? Its own program is signed out too.')) return;
      const out = await post('/api/agent-accounts/logout', { harness: a.harness, account: a.account });
      if (out.error) return say(out.error, true);
      agents = out.agents; paint(); say('signed out');
    });
    host.querySelectorAll('[data-aa-remove]').forEach(b => b.onclick = async () => {
      if (!confirm('Remove the Antigravity sign-in \u201c' + b.dataset.aaRemove + '\u201d? Its login and its records of its answers are deleted. The answers in your conversations stay.')) return;
      const out = await post('/api/agent-accounts/remove', { name: b.dataset.aaRemove });
      if (out.error) return say(out.error, true);
      agents = out.agents; paint(); say('removed');
    });
    const add = host.querySelector('#aaAdd');
    if (add) add.onclick = async () => {
      const input = host.querySelector('#aaName'), name = input.value.trim().toLowerCase();
      if (!name) return input.focus();
      const out = await post('/api/agent-accounts/add', { name });
      if (out.error) return say(out.error, true);
      agents = out.agents; paint();
      const a = agents.find(x => x.account === name);
      if (a) startSign(a.provider, { harness: 'agy', account: name }, { takesCode: true, what: '\u201c' + name + '\u201d' });
    };
    const gl = host.querySelector('[data-aa-google-login]');
    if (gl) gl.onclick = () => startSign('google', { google: true }, { takesCode: true, what: 'the Google account of that project' });
    const off = host.querySelector('[data-aa-google-off]');
    if (off) off.onclick = async () => {
      if (!confirm('Disconnect Google Cloud? The sign-in kept here is deleted and the google-vertex models leave the model menu.')) return;
      const out = await post('/api/agent-accounts/google/disconnect', {});
      if (out.error) return say(out.error, true);
      google = out.google; paint(); say('disconnected');
    };
    const connect = host.querySelector('#aaConnect');
    if (connect) connect.onclick = async () => {
      const val = id => { const el = host.querySelector(id); return el ? el.value.trim() : ''; };
      const state = host.querySelector('#aaGoogleState');
      connect.disabled = true; state.textContent = 'connecting, and asking Google which models the project offers…';
      const out = await post('/api/agent-accounts/google/connect', { project: val('#aaProject'), location: val('#aaLocation') || 'global', serviceAccount: val('#aaService'), file: val('#aaFile'), priority: !!(host.querySelector('#aaPriority') || {}).checked });
      connect.disabled = false;
      if (out.error) { state.textContent = ''; return say(out.error, true); }
      google = out.google; paint();
      say('\u2713 Google Cloud connected' + (out.added && out.added.length ? ': ' + out.added.length + ' models Pi did not list yet were added' : ''));
      const st = host.querySelector('#aaGoogleState');
      if (st && out.note) st.textContent = out.note;
      if (typeof modelCatalog === 'function') modelCatalog(true).catch(() => {});
    };
    // Already connected: the lane changes on its own, the connection stays.
    const lane = host.querySelector('#aaPriority');
    if (lane && google && google.connected) lane.onchange = async () => {
      lane.disabled = true;
      const out = await post('/api/agent-accounts/google/lane', { priority: lane.checked });
      lane.disabled = false;
      if (out.error) { lane.checked = !lane.checked; return say(out.error, true); }
      google = out.google; paint();
      say(out.priority ? 'Gemini 4 now goes through the priority lane' : 'Gemini 4 now goes through the standard lane');
      if (typeof modelCatalog === 'function') modelCatalog(true).catch(() => {});
    };
    bindSign();
  }
})();
