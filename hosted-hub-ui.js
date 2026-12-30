/* hosted-hub-ui.js — Hosted app.rockfrog.ai Mode: "Connect Your Subscriptions & Devices" (design/134).
 *
 * Calm, unified UI mounted inside Settings → AI accounts and available as a
 * first-run dialog when CHATTERING_HOSTED_APP=1:
 *   1. Your AI Subscriptions: OpenAI / Codex, Anthropic / Claude, Antigravity (Google), Meta Muse
 *      (native subscription sign-in OR inline API key + live Connected ✓ badge + Disconnect)
 *   2. Take It Everywhere (Zero Lock-In):
 *      - On your phone: live scannable QR code (GET /api/team/mobile-qr) for iPhone PWA / Android APK
 *      - On your laptop: 1-click "Connect my laptop" → Settings → compute nodes (Remote Hands Companion)
 *      - With your company / self-host: 1-click "Add a Company Hub" + "Export my workspace" (GET /api/hosted/export)
 */
(function () {
  'use strict';

  const UI = window.HostedHubUI = {};

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);

  const DISMISS_KEY = 'chattering.hostedWelcomeDismissed';
  const SAVED_HUBS_KEY = 'chattering.hostedCompanyHubs';

  const hosts = new Set(); // inline Settings host elements
  let backdrop = null;
  let autoChecked = false;
  let oauthPollTimer = null;

  const state = {
    status: null,
    statusError: '',
    loading: false,
    qr: null,
    qrError: '',
    showApkQr: false,
    openKeyBox: {},   // providerId -> boolean
    keyDrafts: {},    // providerId -> string
    keyBusy: {},      // providerId -> boolean
    keyErrors: {},    // providerId -> string
    oauthFlows: {},   // providerId -> flow object
    oauthCodeDrafts: {}, // flowId -> string
    oauthBusy: {},    // providerId -> boolean
    oauthErrors: {},  // providerId -> string
    showHubForm: false,
    hubNameDraft: '',
    hubUrlDraft: '',
    hubError: '',
    exporting: false,
  };

  function getSettingsState() {
    return typeof settingsState !== 'undefined' ? settingsState : null;
  }

  UI.isHostedApp = function isHostedApp() {
    const s = getSettingsState();
    return !!(s && s.hostedApp === true);
  };

  function notify(msg, isErr) {
    if (isErr) {
      if (typeof errToast === 'function') errToast(msg);
    } else if (typeof toast === 'function') {
      toast(msg);
    }
  }

  async function apiJson(method, url, body) {
    const r = await fetch(url, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.error || ('HTTP ' + r.status)), { status: r.status });
    return data;
  }

  function loadSavedHubs() {
    try {
      const raw = JSON.parse(localStorage.getItem(SAVED_HUBS_KEY) || '[]');
      if (!Array.isArray(raw)) return [];
      return raw.filter(h => h && typeof h.url === 'string' && /^https?:\/\//i.test(h.url)).slice(0, 12);
    } catch {
      return [];
    }
  }

  function saveSavedHubs(list) {
    try { localStorage.setItem(SAVED_HUBS_KEY, JSON.stringify(list.slice(0, 12))); } catch {}
  }

  function normalizeHubUrlInput(raw) {
    let s = String(raw || '').trim();
    if (!s) return null;
    if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
    let u;
    try { u = new URL(s); } catch { return null; }
    if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password) return null;
    return u.origin;
  }

  function hasActiveOAuthFlows() {
    return Object.values(state.oauthFlows).some(f => f && ['starting', 'awaiting_browser', 'awaiting_code'].includes(f.status));
  }

  function syncOAuthPolling() {
    const active = hasActiveOAuthFlows() && (backdrop || hosts.size > 0);
    if (active && !oauthPollTimer) {
      oauthPollTimer = setInterval(() => { pollActiveOAuth().catch(() => {}); }, 1500);
    } else if (!active && oauthPollTimer) {
      clearInterval(oauthPollTimer);
      oauthPollTimer = null;
    }
  }

  async function pollActiveOAuth() {
    const activeList = Object.values(state.oauthFlows).filter(
      f => f && f.id && ['starting', 'awaiting_browser', 'awaiting_code'].includes(f.status)
    );
    if (!activeList.length) {
      syncOAuthPolling();
      return;
    }
    let changed = false;
    for (const flow of activeList) {
      try {
        const res = await apiJson('GET', '/api/hosted/ai-accounts/oauth/status?id=' + encodeURIComponent(flow.id));
        if (res.flow) {
          state.oauthFlows[flow.provider] = res.flow;
          changed = true;
          if (res.flow.status === 'done') {
            notify('Subscription connected ✓', false);
          }
        }
        if (res.status) state.status = res.status;
      } catch {
        // Flow expired on server
        delete state.oauthFlows[flow.provider];
        changed = true;
      }
    }
    if (changed) paintAll();
    syncOAuthPolling();
  }

  UI.refresh = async function refresh() {
    if (!UI.isHostedApp()) return null;
    state.loading = true;
    try {
      const [aiRes, qrRes] = await Promise.all([
        apiJson('GET', '/api/hosted/ai-accounts').catch(err => ({ _err: err.message })),
        apiJson('GET', '/api/team/mobile-qr').catch(err => ({ _err: err.message })),
      ]);
      if (aiRes && aiRes._err) {
        state.statusError = aiRes._err;
      } else if (aiRes) {
        state.status = aiRes;
        state.statusError = '';
        if (Array.isArray(aiRes.activeOAuth)) {
          for (const f of aiRes.activeOAuth) {
            if (f && f.provider) state.oauthFlows[f.provider] = f;
          }
        }
      }
      if (qrRes && qrRes._err) {
        state.qrError = qrRes._err;
      } else if (qrRes) {
        state.qr = qrRes;
        state.qrError = '';
      }
    } finally {
      state.loading = false;
    }
    paintAll();
    syncOAuthPolling();
    return state.status;
  };

  async function saveApiKey(cardId, apiKeyProvider) {
    const val = String(state.keyDrafts[cardId] || '').trim();
    if (!val) {
      state.keyErrors[cardId] = 'Paste your API key first.';
      paintAll();
      return;
    }
    state.keyBusy[cardId] = true;
    state.keyErrors[cardId] = '';
    paintAll();
    try {
      const res = await apiJson('POST', '/api/hosted/ai-accounts/api-key', {
        provider: apiKeyProvider,
        apiKey: val,
      });
      state.keyDrafts[cardId] = '';
      state.openKeyBox[cardId] = false;
      if (res.status) state.status = res.status;
      notify('API key saved in your isolated vault ✓', false);
    } catch (err) {
      state.keyErrors[cardId] = err.message || 'Could not save API key.';
    } finally {
      state.keyBusy[cardId] = false;
      paintAll();
    }
  }

  async function startOAuth(providerId) {
    state.oauthBusy[providerId] = true;
    state.oauthErrors[providerId] = '';
    paintAll();
    try {
      const res = await apiJson('POST', '/api/hosted/ai-accounts/oauth/start', { provider: providerId });
      if (res.flow) state.oauthFlows[providerId] = res.flow;
      if (res.status) state.status = res.status;
      syncOAuthPolling();
    } catch (err) {
      state.oauthErrors[providerId] = err.message || 'Could not start subscription sign-in.';
    } finally {
      state.oauthBusy[providerId] = false;
      paintAll();
    }
  }

  async function submitOAuthCode(providerId, flowId) {
    const code = String(state.oauthCodeDrafts[flowId] || '').trim();
    if (!code) {
      state.oauthErrors[providerId] = 'Paste the code from your browser first.';
      paintAll();
      return;
    }
    state.oauthBusy[providerId] = true;
    state.oauthErrors[providerId] = '';
    paintAll();
    try {
      const res = await apiJson('POST', '/api/hosted/ai-accounts/oauth/submit', { id: flowId, code });
      state.oauthCodeDrafts[flowId] = '';
      if (res.flow) state.oauthFlows[providerId] = res.flow;
      syncOAuthPolling();
    } catch (err) {
      state.oauthErrors[providerId] = err.message || 'Could not submit code.';
    } finally {
      state.oauthBusy[providerId] = false;
      paintAll();
    }
  }

  async function cancelOAuth(providerId, flowId) {
    try {
      await apiJson('POST', '/api/hosted/ai-accounts/oauth/cancel', { id: flowId });
    } catch {}
    delete state.oauthFlows[providerId];
    state.oauthErrors[providerId] = '';
    paintAll();
    syncOAuthPolling();
  }

  async function disconnectProvider(providerId) {
    try {
      const res = await apiJson('DELETE', '/api/hosted/ai-accounts/' + encodeURIComponent(providerId));
      delete state.oauthFlows[providerId];
      if (res.status) state.status = res.status;
      notify('Disconnected ✓', false);
    } catch (err) {
      notify(err.message || 'Could not disconnect.', true);
    }
    paintAll();
  }

  async function triggerExport() {
    if (state.exporting) return;
    state.exporting = true;
    paintAll();
    try {
      const r = await fetch('/api/hosted/export', { credentials: 'same-origin' });
      if (!r.ok) {
        const err = await r.json().catch(() => ({}));
        throw new Error(err.error || ('Export failed (' + r.status + ')'));
      }
      const blob = await r.blob();
      const disp = r.headers.get('content-disposition') || '';
      const fnMatch = /filename="([^"]+)"/.exec(disp);
      const filename = fnMatch ? fnMatch[1] : 'chattering-workspace-export.json';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      notify('Workspace exported (zero lock-in) ✓', false);
    } catch (err) {
      notify(err.message || 'Could not export workspace.', true);
    } finally {
      state.exporting = false;
      paintAll();
    }
  }

  function oauthInlineHtml(provId, flow) {
    if (!flow) return '';
    const active = ['starting', 'awaiting_browser', 'awaiting_code'].includes(flow.status);
    return `
      <div class="hh-inline-box" data-hh-oauth-box="${esc(provId)}">
        <div class="hh-desc">${esc(flow.instructions || (flow.status === 'done' ? 'Connected!' : 'Sign in in your browser…'))}</div>
        ${flow.url ? `<div><a class="hh-oauth-link" href="${esc(flow.url)}" target="_blank" rel="noopener">Open sign-in page ↗</a></div>` : ''}
        ${flow.userCode ? `
          <div class="hh-actions">
            <span class="hh-oauth-code" data-hh-device-code>${esc(flow.userCode)}</span>
            <button type="button" class="hh-btn sm" data-hh-copy="${esc(flow.userCode)}">Copy code</button>
          </div>` : ''}
        ${flow.takesCode && active ? `
          <div class="hh-input-row">
            <input type="text" class="hh-input" data-hh-oauth-code="${esc(flow.id)}" value="${esc(state.oauthCodeDrafts[flow.id] || '')}" placeholder="Paste authorization code" autocomplete="off" spellcheck="false">
            <button type="button" class="hh-btn primary sm" data-hh-oauth-submit="${esc(provId)}" data-flow-id="${esc(flow.id)}"${state.oauthBusy[provId] ? ' disabled' : ''}>Submit</button>
          </div>` : ''}
        ${flow.error ? `<p class="hh-error" role="alert">${esc(flow.error)}</p>` : ''}
        <div class="hh-actions">
          <button type="button" class="hh-btn ghost sm" data-hh-oauth-cancel="${esc(provId)}" data-flow-id="${esc(flow.id)}">${active ? 'Cancel sign-in' : 'Dismiss'}</button>
        </div>
      </div>`;
  }

  function providerCardHtml(p) {
    const flow = state.oauthFlows[p.id] || null;
    const keyOpen = !!state.openKeyBox[p.id];
    const keyErr = state.keyErrors[p.id] || '';
    const oauthErr = state.oauthErrors[p.id] || '';
    const badge = p.configured
      ? '<span class="hh-pill ok" data-hh-connected="1">Connected ✓</span>'
      : '<span class="hh-pill">Not connected</span>';
    const keyPlaceholder = p.id === 'openai' ? 'sk-...'
      : p.id === 'anthropic' ? 'sk-ant-...'
      : 'AIza...';

    return `
      <div class="hh-card${p.configured ? ' connected' : ''}" data-hosted-provider="${esc(p.id)}">
        <div class="hh-card-top">
          <div class="hh-card-title">
            <b>${esc(p.name)}</b>
            <span class="hh-maker">${esc(p.maker)}</span>
          </div>
          ${badge}
        </div>
        <p class="hh-desc">${esc(p.description)}</p>
        ${p.hint ? `<div class="hh-hint-line">${esc(p.hint)}</div>` : ''}
        <div class="hh-actions">
          <button type="button" class="hh-btn${p.configured ? '' : ' primary'} sm" data-hh-oauth="${esc(p.id)}"${state.oauthBusy[p.id] ? ' disabled' : ''}>${p.configured ? 'Sign in again' : 'Sign in with subscription'}</button>
          ${p.apiKeySupported ? `<button type="button" class="hh-btn sm" data-hh-key-toggle="${esc(p.id)}">${keyOpen ? 'Hide API key' : 'Use API key'}</button>` : ''}
          ${p.configured ? `<button type="button" class="hh-btn ghost danger sm" data-hh-disconnect="${esc(p.id)}">Disconnect</button>` : ''}
        </div>
        ${oauthErr ? `<p class="hh-error" role="alert">${esc(oauthErr)}</p>` : ''}
        ${oauthInlineHtml(p.id, flow)}
        ${p.apiKeySupported && keyOpen ? `
          <div class="hh-inline-box" data-hh-key-box="${esc(p.id)}">
            <div class="hh-input-row">
              <input type="password" class="hh-input" data-hh-key-input="${esc(p.id)}" value="${esc(state.keyDrafts[p.id] || '')}" placeholder="${esc(keyPlaceholder)}" autocomplete="off" spellcheck="false" aria-label="${esc(p.name)} API key">
              <button type="button" class="hh-btn primary sm" data-hh-key-save="${esc(p.id)}" data-api-provider="${esc(p.apiKeyProvider || p.id)}"${state.keyBusy[p.id] ? ' disabled' : ''}>${state.keyBusy[p.id] ? 'Saving…' : 'Save key'}</button>
            </div>
            ${keyErr ? `<p class="hh-error" role="alert">${esc(keyErr)}</p>` : ''}
          </div>` : ''}
      </div>`;
  }

  function subscriptionsSectionHtml() {
    const st = state.status;
    const providers = (st && Array.isArray(st.providers)) ? st.providers : [
      { id: 'openai', name: 'OpenAI / Codex', maker: 'OpenAI', description: 'Sign in with your ChatGPT Plus / Pro subscription or paste an OpenAI API key.', configured: false, apiKeySupported: true, apiKeyProvider: 'openai' },
      { id: 'anthropic', name: 'Anthropic / Claude', maker: 'Anthropic', description: 'Sign in with your Claude Pro / Max subscription or paste an Anthropic API key.', configured: false, apiKeySupported: true, apiKeyProvider: 'anthropic' },
      { id: 'agy', name: 'Antigravity (Google)', maker: 'Google', description: 'Sign in with your Google Antigravity plan or paste a Google Gemini API key.', configured: false, apiKeySupported: true, apiKeyProvider: 'google' },
      { id: 'muse', name: 'Meta Muse', maker: 'Meta', description: 'Sign in with your Meta Muse subscription.', configured: false, apiKeySupported: false, apiKeyProvider: null },
    ];
    const openrouter = (st && st.apiKeys && st.apiKeys.openrouter) || { configured: false, hint: null };
    const connected = providers.filter(p => p.configured).length + (openrouter.configured ? 1 : 0);

    return `
      <section class="hh-section" data-hosted-section="subscriptions">
        <div class="hh-section-head">
          <h3>1. Your AI Subscriptions</h3>
          <span class="hh-pill${connected > 0 ? ' ok' : ''}" data-hh-summary-pill>${connected > 0 ? `${connected} connected ✓` : 'Bring your own subscription or key'}</span>
        </div>
        <p class="hh-lead">Credentials stay strictly inside your isolated personal vault. Rockfrog never shares your subscriptions with anyone else.</p>
        ${state.statusError ? `<p class="hh-error" role="alert">${esc(state.statusError)}</p>` : ''}
        <div class="hh-sub-grid">
          ${providers.map(providerCardHtml).join('')}
        </div>
        <details class="hh-more-keys"${openrouter.configured || state.openKeyBox.openrouter ? ' open' : ''}>
          <summary>OpenRouter API key ${openrouter.configured ? '· Connected ✓ (' + esc(openrouter.hint || '') + ')' : '(optional)'}</summary>
          <div class="hh-inline-box">
            <div class="hh-input-row">
              <input type="password" class="hh-input" data-hh-key-input="openrouter" value="${esc(state.keyDrafts.openrouter || '')}" placeholder="sk-or-..." autocomplete="off" spellcheck="false" aria-label="OpenRouter API key">
              <button type="button" class="hh-btn primary sm" data-hh-key-save="openrouter" data-api-provider="openrouter"${state.keyBusy.openrouter ? ' disabled' : ''}>Save key</button>
              ${openrouter.configured ? '<button type="button" class="hh-btn ghost danger sm" data-hh-disconnect="openrouter">Disconnect</button>' : ''}
            </div>
            ${state.keyErrors.openrouter ? `<p class="hh-error" role="alert">${esc(state.keyErrors.openrouter)}</p>` : ''}
          </div>
        </details>
      </section>`;
  }

  function devicesSectionHtml() {
    const qr = state.qr;
    const activeQrSvg = qr
      ? (state.showApkQr && qr.android && qr.android.apkQrSvg ? qr.android.apkQrSvg : qr.qrSvg)
      : '';
    const comp = (qr && qr.companion) || {};
    const hubOrigin = (qr && qr.hubUrl) || (typeof location !== 'undefined' ? location.origin : '');
    const settingsDownloadBase = (getSettingsState() && getSettingsState().companionDownloadBase) || '';
    const companionDownloadHtml = (window.CompanionDownloadUI && typeof window.CompanionDownloadUI.renderDownloadHtml === 'function')
      ? window.CompanionDownloadUI.renderDownloadHtml({
          hubUrl: hubOrigin,
          downloadBase: comp.downloadBase || settingsDownloadBase,
          downloads: comp.downloads,
          deepLink: comp.deepLink,
          command: comp.command,
          npxCommand: comp.npxCommand,
          btnClass: 'hh-btn sm',
          primaryBtnClass: 'hh-btn primary sm',
          secondaryBtnClass: 'hh-btn sm',
          smBtnClass: 'hh-btn sm',
          detailsClass: 'hh-cli-details',
          codeBoxClass: 'hh-code-row',
          copyAttr: 'data-hh-copy',
          summaryLabel: 'For developers: run via CLI',
        })
      : `<div class="hh-actions">
          <a class="hh-btn primary sm" data-companion-download="primary" href="${esc((comp.downloads && comp.downloads.macArm64) || 'https://github.com/MaximeRivest/chattering/releases/download/companion-latest/Chattering-Companion-mac-arm64.dmg')}" target="_blank" rel="noopener noreferrer">Download Chattering Companion</a>
          <a class="hh-btn sm" data-companion-open-link="1" href="${esc(comp.deepLink || ('chattering-companion://connect?hub=' + encodeURIComponent(hubOrigin)))}">Already installed? Open Companion</a>
        </div>
        <details class="hh-cli-details" data-companion-cli-details="1">
          <summary>For developers: run via CLI</summary>
          <div class="hh-code-row">
            <code title="${esc(comp.command || `chattering companion --hub ${hubOrigin}`)}">${esc(comp.command || `chattering companion --hub ${hubOrigin}`)}</code>
            <button type="button" class="hh-btn sm" data-hh-copy="${esc(comp.command || `chattering companion --hub ${hubOrigin}`)}">Copy</button>
          </div>
        </details>`;
    const savedHubs = loadSavedHubs();

    return `
      <section class="hh-section" data-hosted-section="devices">
        <div class="hh-section-head">
          <h3>2. Take It Everywhere (Zero Lock-In)</h3>
        </div>
        <p class="hh-lead">Use Chattering on your phone, connect your laptop for local folders, switch to a Company Hub, or export everything anytime.</p>
        <div class="hh-bridge-grid">
          <div class="hh-bridge-card" data-hosted-bridge="phone">
            <h4>On your phone</h4>
            <div class="hh-qr-wrap">
              <div class="hh-qr-box" data-hh-qr="1">${activeQrSvg || `<span class="hh-qr-loading">${esc(state.qrError || 'Loading QR code…')}</span>`}</div>
              ${qr && qr.android && qr.android.apkQrSvg ? `<button type="button" class="hh-btn ghost sm" data-hh-toggle-apk-qr>${state.showApkQr ? 'Show Web / PWA QR' : 'Show Android APK QR'}</button>` : ''}
            </div>
            <p class="hh-desc"><b>iPhone (PWA):</b> Scan with Camera → Safari → Share → <b>Add to Home Screen</b>.</p>
            <p class="hh-desc"><b>Android:</b> Scan to open in Chrome or install the signed APK.</p>
            <div class="hh-bridge-foot">
              <div class="hh-actions">
                ${qr && qr.androidApkUrl ? `<a class="hh-btn sm" href="${esc(qr.androidApkUrl)}" target="_blank" rel="noopener">Android APK ↗</a>` : ''}
                ${qr && qr.hubUrl ? `<button type="button" class="hh-btn ghost sm" data-hh-copy="${esc(qr.hubUrl)}">Copy URL</button>` : ''}
              </div>
            </div>
          </div>

          <div class="hh-bridge-card" data-hosted-bridge="laptop">
            <h4>On your laptop (local files)</h4>
            <p class="hh-desc">Connect your Mac, Windows, or Linux computer with one click so agents can work inside folders you choose — zero terminal, zero SSH.</p>
            ${companionDownloadHtml}
            <div class="hh-bridge-foot">
              <button type="button" class="hh-btn ghost sm" data-hh-connect-laptop>Manage paired laptops &amp; codes</button>
            </div>
          </div>

          <div class="hh-bridge-card" data-hosted-bridge="company">
            <h4>With your company or self-host</h4>
            <p class="hh-desc">Zero lock-in. Switch to your team’s self-hosted Hub anytime, or download a clean archive of your workspace and conversations.</p>
            ${savedHubs.length ? `
              <div class="hh-hub-list">
                ${savedHubs.map((h, i) => `
                  <div class="hh-hub-item">
                    <a href="${esc(h.url)}" target="_blank" rel="noopener">${esc(h.name || h.url)} ↗</a>
                    <button type="button" class="hh-btn ghost sm" data-hh-remove-hub="${i}" aria-label="Remove hub">✕</button>
                  </div>`).join('')}
              </div>` : ''}
            ${state.showHubForm ? `
              <div class="hh-inline-box" data-hh-hub-form="1">
                <input type="text" class="hh-input" data-hh-hub-name value="${esc(state.hubNameDraft)}" placeholder="Hub name (e.g. Acme Corp)" autocomplete="off">
                <input type="text" class="hh-input" data-hh-hub-url value="${esc(state.hubUrlDraft)}" placeholder="https://acme.rockfrog.team" autocomplete="off" spellcheck="false">
                ${state.hubError ? `<p class="hh-error" role="alert">${esc(state.hubError)}</p>` : ''}
                <div class="hh-actions">
                  <button type="button" class="hh-btn primary sm" data-hh-hub-save>Save &amp; open Hub</button>
                  <button type="button" class="hh-btn ghost sm" data-hh-hub-cancel>Cancel</button>
                </div>
              </div>` : ''}
            <div class="hh-bridge-foot">
              <div class="hh-actions">
                <button type="button" class="hh-btn sm" data-hh-add-hub>Add a Company Hub</button>
                <button type="button" class="hh-btn sm" data-hh-export${state.exporting ? ' disabled' : ''}>${state.exporting ? 'Exporting…' : 'Export my workspace'}</button>
              </div>
            </div>
          </div>
        </div>
      </section>`;
  }

  function renderPanelHtml() {
    return `<div class="hh-root" data-hosted-hub="1">${subscriptionsSectionHtml()}${devicesSectionHtml()}</div>`;
  }

  function bindPanel(root) {
    root.querySelectorAll('[data-hh-oauth]').forEach(btn => {
      btn.onclick = () => startOAuth(btn.dataset.hhOauth);
    });
    root.querySelectorAll('[data-hh-key-toggle]').forEach(btn => {
      btn.onclick = () => {
        const id = btn.dataset.hhKeyToggle;
        state.openKeyBox[id] = !state.openKeyBox[id];
        state.keyErrors[id] = '';
        paintAll();
      };
    });
    root.querySelectorAll('[data-hh-key-input]').forEach(inp => {
      inp.oninput = () => { state.keyDrafts[inp.dataset.hhKeyInput] = inp.value; };
      inp.onkeydown = e => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          const id = inp.dataset.hhKeyInput;
          const saveBtn = root.querySelector(`[data-hh-key-save="${CSS.escape(id)}"]`);
          if (saveBtn) saveBtn.click();
        }
      };
    });
    root.querySelectorAll('[data-hh-key-save]').forEach(btn => {
      btn.onclick = () => saveApiKey(btn.dataset.hhKeySave, btn.dataset.apiProvider || btn.dataset.hhKeySave);
    });
    root.querySelectorAll('[data-hh-disconnect]').forEach(btn => {
      btn.onclick = () => disconnectProvider(btn.dataset.hhDisconnect);
    });
    root.querySelectorAll('[data-hh-oauth-code]').forEach(inp => {
      inp.oninput = () => { state.oauthCodeDrafts[inp.dataset.hhOauthCode] = inp.value; };
      inp.onkeydown = e => e.stopPropagation();
    });
    root.querySelectorAll('[data-hh-oauth-submit]').forEach(btn => {
      btn.onclick = () => submitOAuthCode(btn.dataset.hhOauthSubmit, btn.dataset.flowId);
    });
    root.querySelectorAll('[data-hh-oauth-cancel]').forEach(btn => {
      btn.onclick = () => cancelOAuth(btn.dataset.hhOauthCancel, btn.dataset.flowId);
    });
    root.querySelectorAll('[data-hh-copy]').forEach(btn => {
      btn.onclick = async () => {
        const val = btn.dataset.hhCopy || '';
        try {
          if (typeof copyText === 'function') await copyText(val);
          else if (navigator.clipboard) await navigator.clipboard.writeText(val);
          notify('Copied ✓', false);
        } catch (err) {
          notify(err.message || 'Could not copy', true);
        }
      };
    });
    const apkToggle = root.querySelector('[data-hh-toggle-apk-qr]');
    if (apkToggle) {
      apkToggle.onclick = () => { state.showApkQr = !state.showApkQr; paintAll(); };
    }
    const laptopBtn = root.querySelector('[data-hh-connect-laptop]');
    if (laptopBtn) {
      laptopBtn.onclick = () => {
        UI.close({ markDismissed: false });
        if (typeof showSettingsPane === 'function') showSettingsPane('compute');
      };
    }
    const addHubBtn = root.querySelector('[data-hh-add-hub]');
    if (addHubBtn) {
      addHubBtn.onclick = () => {
        state.showHubForm = !state.showHubForm;
        state.hubError = '';
        paintAll();
      };
    }
    const hubNameInp = root.querySelector('[data-hh-hub-name]');
    if (hubNameInp) {
      hubNameInp.oninput = () => { state.hubNameDraft = hubNameInp.value; };
      hubNameInp.onkeydown = e => e.stopPropagation();
    }
    const hubUrlInp = root.querySelector('[data-hh-hub-url]');
    if (hubUrlInp) {
      hubUrlInp.oninput = () => { state.hubUrlDraft = hubUrlInp.value; };
      hubUrlInp.onkeydown = e => e.stopPropagation();
    }
    const hubSave = root.querySelector('[data-hh-hub-save]');
    if (hubSave) {
      hubSave.onclick = () => {
        const origin = normalizeHubUrlInput(state.hubUrlDraft);
        if (!origin) {
          state.hubError = 'Enter a valid Hub address (for example https://acme.rockfrog.team).';
          paintAll();
          return;
        }
        const name = String(state.hubNameDraft || '').trim() || origin.replace(/^https?:\/\//i, '');
        const list = loadSavedHubs().filter(h => h.url !== origin);
        list.unshift({ name, url: origin });
        saveSavedHubs(list);
        state.hubNameDraft = '';
        state.hubUrlDraft = '';
        state.hubError = '';
        state.showHubForm = false;
        paintAll();
        notify('Company Hub saved ✓', false);
      };
    }
    const hubCancel = root.querySelector('[data-hh-hub-cancel]');
    if (hubCancel) {
      hubCancel.onclick = () => { state.showHubForm = false; state.hubError = ''; paintAll(); };
    }
    root.querySelectorAll('[data-hh-remove-hub]').forEach(btn => {
      btn.onclick = () => {
        const idx = Number(btn.dataset.hhRemoveHub);
        const list = loadSavedHubs();
        if (idx >= 0 && idx < list.length) {
          list.splice(idx, 1);
          saveSavedHubs(list);
          paintAll();
        }
      };
    });
    const exportBtn = root.querySelector('[data-hh-export]');
    if (exportBtn) {
      exportBtn.onclick = () => triggerExport();
    }
  }

  function paintModal() {
    if (!backdrop) return;
    backdrop.innerHTML = `
      <div class="hh-dialog" role="dialog" aria-modal="false" aria-labelledby="hhDialogTitle" data-hosted-dialog="1">
        <div class="hh-dialog-head">
          <div class="hh-brand">
            <span class="hh-dot" aria-hidden="true"></span>
            <div>
              <h2 class="hh-title" id="hhDialogTitle">Connect Your Subscriptions &amp; Devices</h2>
              <p class="hh-sub">Your isolated cloud workspace on Chattering — bring your own AI plans, connect anywhere, export anytime.</p>
            </div>
          </div>
          <button type="button" class="hh-close" data-hh-close aria-label="Close" title="Close (Esc)">✕</button>
        </div>
        <div class="hh-dialog-body">${renderPanelHtml()}</div>
        <div class="hh-dialog-foot">
          <span class="hh-sub">You can reopen this anytime in <b>Settings → AI accounts</b>.</span>
          <button type="button" class="hh-btn primary" data-hh-start-chat>Start chatting</button>
        </div>
      </div>`;
    backdrop.querySelectorAll('[data-hh-close]').forEach(b => {
      b.onclick = () => UI.close({ markDismissed: true });
    });
    const startBtn = backdrop.querySelector('[data-hh-start-chat]');
    if (startBtn) {
      startBtn.onclick = () => {
        UI.close({ markDismissed: true });
        if (typeof chatV2Enabled === 'function' && chatV2Enabled() && typeof showV2Chat === 'function') {
          const ws = getSettingsState()?.hostedWorkspace || '';
          showV2Chat({ draftCwd: ws });
        }
      };
    }
    bindPanel(backdrop);
  }

  function paintAll() {
    for (const el of [...hosts]) {
      if (!el || !el.isConnected) {
        hosts.delete(el);
        continue;
      }
      el.innerHTML = renderPanelHtml();
      bindPanel(el);
    }
    if (backdrop && backdrop.isConnected) paintModal();
  }

  function onGlobalKeydown(e) {
    if (!backdrop) return;
    if (document.querySelector('dialog[open]')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      UI.close({ markDismissed: true });
    }
  }

  UI.mount = function mount(el) {
    if (!el || !UI.isHostedApp()) return;
    for (const h of [...hosts]) if (!h || !h.isConnected) hosts.delete(h);
    hosts.add(el);
    el.innerHTML = renderPanelHtml();
    bindPanel(el);
    UI.refresh().catch(() => {});
  };

  UI.open = function open() {
    if (!backdrop) {
      backdrop = document.createElement('div');
      backdrop.className = 'hh-backdrop';
      backdrop.dataset.hostedModal = '1';
      backdrop.addEventListener('click', e => {
        if (e.target === backdrop) UI.close({ markDismissed: true });
      });
      document.body.appendChild(backdrop);
      document.addEventListener('keydown', onGlobalKeydown, true);
    }
    paintModal();
    UI.refresh().catch(() => {});
  };

  UI.close = function close({ markDismissed = false } = {}) {
    if (backdrop) {
      backdrop.remove();
      backdrop = null;
      document.removeEventListener('keydown', onGlobalKeydown, true);
    }
    if (markDismissed) {
      try { localStorage.setItem(DISMISS_KEY, '1'); } catch {}
    }
    syncOAuthPolling();
  };

  UI.isOpen = function isOpen() {
    return !!(backdrop && backdrop.isConnected);
  };

  UI.maybeAutoOpen = function maybeAutoOpen() {
    if (autoChecked || backdrop || !UI.isHostedApp()) return;
    autoChecked = true;
    // If an inline Hosted panel is already visible on screen (e.g. home welcome
    // or Settings → AI accounts), do not layer a duplicate dialog on top of it.
    for (const el of hosts) {
      if (el && el.isConnected) return;
    }
    try {
      if (localStorage.getItem(DISMISS_KEY) === '1') return;
    } catch {}
    const listCount = typeof sessions !== 'undefined' && Array.isArray(sessions)
      ? sessions.filter(s => s && s.key).length
      : 0;
    if (listCount > 0) return;
    UI.open();
  };
})();
