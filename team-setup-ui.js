/* team-setup-ui.js — Settings → Team Setup Wizard, Instant Offboarding Modal,
   and Searchable Team Audit Log (design/124). */
(function () {
  'use strict';

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtBytes(n) {
    const v = Number(n) || 0;
    if (v >= 1024 * 1024 * 1024) return (v / (1024 * 1024 * 1024)).toFixed(2) + ' GiB';
    if (v >= 1024 * 1024) return (v / (1024 * 1024)).toFixed(1) + ' MiB';
    if (v >= 1024) return (v / 1024).toFixed(1) + ' KiB';
    return v + ' B';
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso);
      return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch { return String(iso); }
  }

  function splitList(raw) {
    return String(raw || '').split(/[\s,]+/).map(x => x.trim()).filter(Boolean);
  }

  let setupData = null;
  let relayData = null;
  let mobileQrData = null;
  let mobileQrShowApk = false;
  let mobileQrUseNpx = false;
  let auditData = { entries: [], total: 0 };
  let auditFilters = { q: '', actionPrefix: '', ok: '', limit: 50 };
  let lastReceipt = null;
  let ssoProbeState = null; // { busy, ok, message }
  let wizardStatus = null;  // { cls, text }
  let relayStatus = null;   // { cls, text }
  let relayBusy = false;
  let confirmRelease = false;
  let relayDraft = { slug: '', relayUrl: '', inviteCode: '' };
  let offboardTarget = null;
  let activeRoot = null;

  function canAdmin() {
    return typeof settingsState !== 'undefined' && settingsState && settingsState.canManageUsers !== false;
  }

  async function fetchJson(url, opts) {
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }

  let lastLoadedAt = 0;
  let loadInflight = null;
  const WARM_TTL_MS = 15 * 1000;

  async function loadAll({ force = false, refresh = false } = {}) {
    if (!force && loadInflight) return loadInflight;
    const isWarm = !force && !refresh && lastLoadedAt > 0 && (Date.now() - lastLoadedAt) < WARM_TTL_MS && (canAdmin() ? Boolean(setupData) : Boolean(mobileQrData));
    if (isWarm) {
      if (activeRoot && activeRoot.isConnected !== false) paintInto(activeRoot);
      return;
    }
    const run = (async () => {
      const qrPromise = fetchJson('/api/team/mobile-qr').catch(e => ({ _error: e.message }));
      if (!canAdmin()) {
        mobileQrData = await qrPromise;
        lastLoadedAt = Date.now();
        if (activeRoot && activeRoot.isConnected !== false) paintInto(activeRoot);
        return;
      }
      // Run setup-status (which already includes relay status), mobile-qr, and
      // audit in parallel — avoiding a redundant /api/team/relay roundtrip and
      // serial waterfall before first paint.
      const setupUrl = refresh ? '/api/team/setup-status?refresh=1' : '/api/team/setup-status';
      const setupPromise = fetchJson(setupUrl).catch(e => ({ _error: e.message }));
      const auditPromise = loadAudit();
      const [setupRes, qrRes] = await Promise.all([setupPromise, qrPromise]);
      setupData = setupRes;
      relayData = (setupRes && !setupRes._error && setupRes.relay) ? setupRes.relay : relayData;
      mobileQrData = qrRes;
      if (activeRoot && activeRoot.isConnected !== false) paintInto(activeRoot);
      await auditPromise;
      lastLoadedAt = Date.now();
      if (activeRoot && activeRoot.isConnected !== false) paintInto(activeRoot);
    })().finally(() => {
      if (loadInflight === run) loadInflight = null;
    });
    loadInflight = run;
    return run;
  }

  async function loadAudit() {
    if (!canAdmin()) return;
    const qs = new URLSearchParams();
    if (auditFilters.q) qs.set('q', auditFilters.q);
    if (auditFilters.actionPrefix) qs.set('actionPrefix', auditFilters.actionPrefix);
    if (auditFilters.ok) qs.set('ok', auditFilters.ok);
    qs.set('limit', String(auditFilters.limit || 50));
    try {
      auditData = await fetchJson('/api/team/audit?' + qs.toString());
    } catch (e) {
      auditData = { entries: [], total: 0, _error: e.message };
    }
  }

  function exportUrl(format) {
    const qs = new URLSearchParams({ format });
    if (auditFilters.q) qs.set('q', auditFilters.q);
    if (auditFilters.actionPrefix) qs.set('actionPrefix', auditFilters.actionPrefix);
    if (auditFilters.ok) qs.set('ok', auditFilters.ok);
    return '/api/team/audit/export?' + qs.toString();
  }

  function provBadge(u) {
    if (u.disabled) return '<span class="tsw-pill error">Disabled</span>';
    if (u.account) return `<span class="tsw-pill ok">OS: ${esc(u.account)}</span>`;
    const st = u.sso && u.sso.provisioningStatus;
    if (st === 'pending-os-account') return `<span class="tsw-pill warn" title="${esc(u.sso.provisioningMessage || '')}">OS account needed</span>`;
    if (st === 'provision-failed') return `<span class="tsw-pill error" title="${esc(u.sso.provisioningMessage || '')}">Provision failed</span>`;
    if (st === 'workspace-only') return '<span class="tsw-pill ok">Workspace-only</span>';
    return '<span class="tsw-pill">Shared / Hub</span>';
  }

  function summarizeDetail(detail) {
    if (!detail || typeof detail !== 'object') return '';
    const keys = Object.keys(detail);
    if (!keys.length) return '';
    const parts = [];
    for (const k of keys.slice(0, 5)) {
      const v = detail[k];
      if (v === undefined || v === null || v === '') continue;
      if (typeof v === 'object') parts.push(`${k}: ${JSON.stringify(v)}`);
      else parts.push(`${k}: ${v}`);
    }
    const text = parts.join(' · ');
    return text.length > 180 ? text.slice(0, 177) + '…' : text;
  }

  function relayStateBadge(relay) {
    const st = (relay && relay.state) || 'disconnected';
    if (st === 'connected') return '<span class="tsw-pill ok">Connected</span>';
    if (st === 'connecting') return '<span class="tsw-pill warn">Connecting…</span>';
    if (st === 'reconnecting') return '<span class="tsw-pill warn">Reconnecting…</span>';
    if (relay && relay.lastError) return '<span class="tsw-pill error">Disconnected</span>';
    return '<span class="tsw-pill">Disconnected</span>';
  }

  function renderRelayCardHtml() {
    const r = relayData || (setupData && setupData.relay) || {
      state: 'disconnected',
      configured: false,
      slug: '',
      publicUrl: '',
      relayUrl: 'https://relay.rockfrog.team',
      defaultRelayUrl: 'https://relay.rockfrog.team',
      tokenHint: '',
      lastError: '',
    };
    const isClaimed = Boolean(r.configured && r.slug);
    const isActive = r.state === 'connected' || r.state === 'connecting' || r.state === 'reconnecting';
    const statusText = (relayStatus && relayStatus.text) || '';
    const statusCls = (relayStatus && relayStatus.cls) || '';

    const body = isClaimed
      ? `<div class="tsw-code-box">
          <a class="tsw-relay-url" id="tswRelayPublicUrl" href="${esc(r.publicUrl)}" target="_blank" rel="noopener noreferrer">${esc(r.publicUrl)}</a>
          <button type="button" class="tsw-btn sm" id="tswCopyRelayUrl">Copy</button>
        </div>
        <div class="tsw-relay-meta">
          <span>Relay: <code class="tsw-mono">${esc(r.relayUrl)}</code></span>
          ${r.tokenHint ? `<span>Credential: <code class="tsw-mono">${esc(r.tokenHint)}</code></span>` : ''}
          ${r.state === 'connected' ? `<span>Streams: ${Number(r.activeStreams || 0)}</span>` : ''}
          ${r.state === 'connected' && r.connectedAt ? `<span>Connected ${esc(fmtTime(r.connectedAt))}</span>` : ''}
        </div>
        ${r.lastError ? `<div class="tsw-status error">${esc(r.lastError)}</div>` : ''}
        <div class="tsw-actions">
          ${isActive
            ? `<button type="button" class="tsw-btn" id="tswRelayDisconnect"${relayBusy ? ' disabled' : ''}>Disconnect</button>`
            : `<button type="button" class="tsw-btn primary" id="tswRelayReconnect"${relayBusy ? ' disabled' : ''}>Reconnect</button>`}
          ${confirmRelease
            ? `<button type="button" class="tsw-btn danger" id="tswRelayReleaseConfirm"${relayBusy ? ' disabled' : ''}>Confirm release (${esc(r.slug)})</button>
               <button type="button" class="tsw-btn sm" id="tswRelayReleaseCancel"${relayBusy ? ' disabled' : ''}>Cancel</button>`
            : `<button type="button" class="tsw-btn danger" id="tswRelayRelease"${relayBusy ? ' disabled' : ''}>Release</button>`}
          <span id="tswRelayStatus" class="tsw-status ${esc(statusCls)}">${esc(statusText)}</span>
        </div>`
      : `<div class="tsw-field wide">
          <label for="tswRelaySlug">Team slug</label>
          <div class="tsw-slug-input">
            <input id="tswRelaySlug" class="mono" type="text" placeholder="acme" autocomplete="off" spellcheck="false" maxlength="32" value="${esc(relayDraft.slug)}">
            <span class="tsw-slug-suffix">.rockfrog.team</span>
          </div>
          <small>3–32 lowercase letters, digits, or hyphens. Your Hub connects outbound over TLS — no DNS records, no open firewall ports, and zero team data stored on the relay.</small>
        </div>
        <details class="tsw-relay-adv"${relayDraft.relayUrl || relayDraft.inviteCode ? ' open' : ''}>
          <summary>Self-hosted relay URL or invite code (optional)</summary>
          <div class="tsw-grid" style="margin-top:8px">
            <div class="tsw-field">
              <label for="tswRelayUrl">Relay URL</label>
              <input id="tswRelayUrl" class="mono" type="url" placeholder="${esc(r.defaultRelayUrl || 'https://relay.rockfrog.team')}" value="${esc(relayDraft.relayUrl)}">
            </div>
            <div class="tsw-field">
              <label for="tswRelayInvite">Invite code</label>
              <input id="tswRelayInvite" type="password" autocomplete="off" placeholder="optional" value="${esc(relayDraft.inviteCode)}">
            </div>
          </div>
        </details>
        <div class="tsw-actions">
          <button type="button" class="primary" id="tswRelayClaim"${relayBusy ? ' disabled' : ''}>Claim &amp; Connect</button>
          <span id="tswRelayStatus" class="tsw-status ${esc(statusCls)}">${esc(statusText)}</span>
        </div>`;

    return `<section class="tsw-card" id="tswRelayCard">
      <div class="tsw-card-head">
        <div>
          <h3>Zero-DNS Team Address (<code>*.rockfrog.team</code>)</h3>
          <small>Encrypted outbound tunnel with zero DNS setup, zero request-body logging, and instant self-hosting portability.</small>
        </div>
        ${relayStateBadge(r)}
      </div>
      ${body}
    </section>`;
  }

  function renderModalHtml() {
    if (!offboardTarget) return '';
    const u = offboardTarget;
    const isAlready = !!u.disabled;
    return `<div class="tsw-modal-backdrop" id="tswOffboardBackdrop" role="dialog" aria-modal="true" aria-labelledby="tswOffboardTitle">
      <div class="tsw-modal">
        <h3 id="tswOffboardTitle">${isAlready ? 'Re-sweep offboarded member' : 'Offboard ' + esc(u.name)}</h3>
        <p class="tsw-lead">This immediately revokes <strong>${esc(u.name)}</strong>${u.sso && u.sso.email ? ` (<code>${esc(u.sso.email)}</code>)` : ''} across the entire Chattering hub and writes a permanent audit receipt:</p>
        <ul>
          <li>Disable account &amp; revoke all browser sessions and invite tokens</li>
          <li>Close live SSE event streams &amp; collaborative editor WebSockets</li>
          <li>Abort active Classic &amp; v2 agent runs, goals, and live terminals</li>
          <li>Disconnect &amp; revoke personal Remote Hands laptop nodes</li>
          <li>Revoke active Company AI Gateway grants (<code>cgw_…</code>)</li>
          <li>Revoke paired hotkeys helpers, browser extensions &amp; Anywhere phones</li>
          <li>Sleep cloud project-env workspaces (preserving uncommitted worktrees for handoff)</li>
        </ul>
        <div class="tsw-field">
          <label for="tswOffboardReason">Reason (recorded in audit log)</label>
          <input id="tswOffboardReason" type="text" placeholder="e.g. Departed team" autocomplete="off">
        </div>
        <label class="tsw-check-row">
          <input id="tswOffboardDestroyWs" type="checkbox">
          <span>Also permanently <strong>destroy</strong> their cloud project-env workspaces (uncommitted edits will be deleted)</span>
        </label>
        <label class="tsw-check-row">
          <input id="tswOffboardPurgeCreds" type="checkbox">
          <span>Also permanently <strong>purge</strong> their personal tool credentials from the vault (GitHub/GitLab/MCP tokens)</span>
        </label>
        <div id="tswOffboardErr" class="tsw-status error"></div>
        <div class="tsw-actions">
          <button type="button" class="tsw-btn" id="tswOffboardCancel">Cancel</button>
          <button type="button" class="tsw-btn danger" id="tswOffboardConfirm">${isAlready ? 'Run offboarding sweep' : 'Offboard member now'}</button>
        </div>
      </div>
    </div>`;
  }

  function safeSvgMarkup(raw) {
    const s = String(raw || '').trim();
    return s.startsWith('<svg ') && s.endsWith('</svg>') ? s : '';
  }

  function renderMobileQrCardHtml() {
    const fallbackOrigin = (typeof location !== 'undefined' && location.origin) || '';
    const d = mobileQrData && !mobileQrData._error && mobileQrData.hubUrl ? mobileQrData : null;
    if (mobileQrData && mobileQrData._error) {
      return `<section class="tsw-card" id="tswMobileQrCard">
        <div class="tsw-card-head">
          <div>
            <h3>Get Chattering on your phone &amp; laptop</h3>
            <small>Scan once to open this Hub on iPhone or Android, or launch the zero-CLI Desktop Companion.</small>
          </div>
        </div>
        <div class="tsw-status error">Could not load mobile QR details: ${esc(mobileQrData._error)}</div>
      </section>`;
    }
    const hubUrl = (d && d.hubUrl) || fallbackOrigin || 'https://chattering.yourcompany.com';
    const oidcEnabled = Boolean(d && d.oidcEnabled);
    const oidcLabel = oidcEnabled ? (d.oidcName ? `SSO · ${d.oidcName}` : 'Company SSO (OIDC)') : 'Token / Invite sign-in';
    const android = (d && d.android) || {};
    const apkUrl = (d && d.androidApkUrl) || android.apkUrl || 'https://github.com/MaximeRivest/chattering/releases/download/android/Chattering-android.apk';
    const apkVer = (d && d.androidVersion) || android.version || '';
    const hubQrSvg = safeSvgMarkup(d && d.qrSvg);
    const apkQrSvg = safeSvgMarkup(android.apkQrSvg);
    const showingApkQr = Boolean(mobileQrShowApk && apkQrSvg);
    const activeSvg = showingApkQr ? apkQrSvg : hubQrSvg;
    const iphoneSteps = (d && d.iphonePwa && Array.isArray(d.iphonePwa.steps) && d.iphonePwa.steps.length)
      ? d.iphonePwa.steps
      : [
          'Scan the QR code with your iPhone Camera to open Chattering in Safari.',
          'Tap Share (↑) → Add to Home Screen for the full-screen Chattering app.',
        ];
    const comp = (d && d.companion) || {};
    const cliCmd = comp.command || `chattering companion --hub ${hubUrl}`;
    const npxCmd = comp.npxCommand || `npx --yes github:MaximeRivest/chattering companion --hub ${hubUrl}`;
    const shownCmd = mobileQrUseNpx ? npxCmd : cliCmd;
    const settingsBase = (typeof settingsState !== 'undefined' && settingsState && settingsState.companionDownloadBase) || '';
    const dlBase = comp.downloadBase || settingsBase || 'https://github.com/MaximeRivest/chattering/releases/download/companion-latest';
    const dlMap = comp.downloads || {
      macArm64: `${dlBase}/Chattering-Companion-mac-arm64.dmg`,
      macX64: `${dlBase}/Chattering-Companion-mac-x64.dmg`,
      winX64: `${dlBase}/Chattering-Companion-win-x64.exe`,
      linuxX64: `${dlBase}/Chattering-Companion-linux-x64.tar.gz`,
      linuxArm64: `${dlBase}/Chattering-Companion-linux-arm64.tar.gz`,
    };
    const deepLink = comp.deepLink || `chattering-companion://connect?hub=${encodeURIComponent(hubUrl)}`;
    const companionBlockHtml = (typeof window !== 'undefined' && window.CompanionDownloadUI && typeof window.CompanionDownloadUI.renderDownloadHtml === 'function')
      ? window.CompanionDownloadUI.renderDownloadHtml({
          hubUrl,
          downloadBase: dlBase,
          downloads: dlMap,
          deepLink,
          command: cliCmd,
          npxCommand: npxCmd,
          useNpx: mobileQrUseNpx,
          showNpxToggle: true,
          btnClass: 'tsw-btn',
          primaryBtnClass: 'tsw-btn primary',
          secondaryBtnClass: 'tsw-btn',
          smBtnClass: 'tsw-btn sm',
          detailsClass: 'tsw-cli-details',
          codeBoxClass: 'tsw-code-box',
          cliCodeId: 'tswCompanionCmd',
          copyBtnId: 'tswCopyCompanion',
          toggleNpxBtnId: 'tswToggleNpx',
          summaryLabel: 'For developers: run via CLI',
        })
      : `<div class="cdl-wrap" data-companion-download-ui="1">
          <div class="cdl-actions">
            <a class="tsw-btn primary" data-companion-download="primary" href="${esc(dlMap.macArm64)}" target="_blank" rel="noopener noreferrer">Download Chattering Companion for Mac</a>
            <a class="tsw-btn" data-companion-open-link="1" href="${esc(deepLink)}">Already installed? Open Companion</a>
          </div>
          <div class="cdl-others">
            <span class="cdl-others-label">Other platforms:</span>
            <a class="cdl-os-link" data-companion-download="macX64" href="${esc(dlMap.macX64)}" target="_blank" rel="noopener noreferrer">Mac (Intel)</a>
            <span class="cdl-sep" aria-hidden="true">·</span>
            <a class="cdl-os-link" data-companion-download="winX64" href="${esc(dlMap.winX64)}" target="_blank" rel="noopener noreferrer">Windows</a>
            <span class="cdl-sep" aria-hidden="true">·</span>
            <a class="cdl-os-link" data-companion-download="linuxX64" href="${esc(dlMap.linuxX64)}" target="_blank" rel="noopener noreferrer">Linux</a>
            <span class="cdl-sep" aria-hidden="true">·</span>
            <a class="cdl-os-link" data-companion-download="linuxArm64" href="${esc(dlMap.linuxArm64)}" target="_blank" rel="noopener noreferrer">Linux (ARM64)</a>
          </div>
          <details class="tsw-cli-details" data-companion-cli-details="1">
            <summary>For developers: run via CLI</summary>
            <div class="cdl-cli-body">
              <div class="tsw-code-box">
                <code id="tswCompanionCmd">${esc(shownCmd)}</code>
                <button type="button" class="tsw-btn sm" id="tswCopyCompanion">Copy</button>
                <button type="button" class="tsw-btn sm" id="tswToggleNpx">${mobileQrUseNpx ? 'Use chattering CLI' : 'Use npx'}</button>
              </div>
            </div>
          </details>
        </div>`;

    return `<section class="tsw-card" id="tswMobileQrCard">
      <div class="tsw-card-head">
        <div>
          <h3>Get Chattering on your phone &amp; laptop</h3>
          <small>Scan one QR code for iPhone (Safari PWA) or Android (APK + OIDC), or launch the zero-CLI Desktop Companion.</small>
        </div>
        <span class="tsw-pill ${oidcEnabled ? 'ok' : ''}">${esc(oidcLabel)}</span>
      </div>

      ${d && d.isLoopback ? `<div class="tsw-status warn">Currently pointing at a local address (<code>${esc(hubUrl)}</code>). Claim a <code>*.rockfrog.team</code> address or set a Public HTTPS URL so phones on Wi‑Fi or cellular can reach this Hub.</div>` : ''}

      <div class="tsw-qr-grid">
        <div class="tsw-qr-col">
          <div class="tsw-qr-frame" id="tswMobileQrSvg">
            ${activeSvg || '<span class="tsw-qr-loading">Loading QR…</span>'}
          </div>
          <div class="tsw-qr-caption">
            <strong>${showingApkQr ? 'Android APK Download' : 'Open Chattering Hub'}</strong>
            <code class="tsw-mono">${esc(showingApkQr ? apkUrl : hubUrl)}</code>
          </div>
          ${apkQrSvg ? `<button type="button" class="tsw-btn sm" id="tswQrToggleApk">${showingApkQr ? 'Back to Hub QR' : 'Show Android APK QR'}</button>` : ''}
        </div>

        <div class="tsw-qr-info">
          <div class="tsw-qr-block">
            <h4>Phone (Android &amp; iPhone)</h4>
            <div class="tsw-qr-actions">
              <a class="tsw-btn primary" id="tswAndroidApkBtn" style="text-decoration:none;display:inline-flex;align-items:center" href="${esc(apkUrl)}" target="_blank" rel="noopener noreferrer">Download Android APK${apkVer ? ' (v' + esc(apkVer) + ')' : ''}</a>
              <button type="button" class="tsw-btn" id="tswCopyHubUrl">Copy Hub URL</button>
            </div>
            <p class="tsw-qr-hint"><strong>Android:</strong> Install the APK, open Chattering, and scan this Hub QR code${oidcEnabled ? ' to sign in with ' + esc(d.oidcName || 'company SSO') : ''}.</p>
            <div class="tsw-qr-pwa">
              <strong>iPhone (Safari · Add to Home Screen):</strong>
              <ol>
                ${iphoneSteps.map(step => `<li>${esc(step)}</li>`).join('')}
              </ol>
            </div>
          </div>

          <div class="tsw-qr-block">
            <h4>Laptop (Chattering Companion)</h4>
            <p class="tsw-qr-hint">Download and double-click to connect local folders (ask / read-only / full) or run bot-free meeting capture — no terminal required:</p>
            ${companionBlockHtml}
          </div>
        </div>
      </div>
    </section>`;
  }

  function renderBodyHtml() {
    if (!canAdmin()) {
      return `<div class="tsw-wrap">
        <div>
          <h2>team</h2>
          <p class="tsw-lead">Open your team's Chattering Hub on your phone or connect your laptop with the Desktop Companion.</p>
        </div>
        ${renderMobileQrCardHtml()}
        <p class="tsw-lead">Only the hub owner or an administrator can configure SSO, offboard members, or inspect the team audit log.</p>
      </div>`;
    }
    if (!setupData) {
      return `<h2>team</h2><p class="tsw-lead">Loading team setup status, roster, and audit log…</p>`;
    }
    if (setupData._error) {
      return `<h2>team</h2><p class="tsw-status error">Could not load team status: ${esc(setupData._error)}</p><button type="button" class="tsw-btn" id="tswReload">Retry</button>`;
    }

    const d = setupData;
    const sso = d.sso || {};
    const iso = d.isolation || {};
    const budgets = d.budgets || { monthlyPerPerson: null, people: {} };
    const backup = d.backup || {};
    const users = Array.isArray(d.users) ? d.users : [];
    const nonOwners = users.filter(u => u.role !== 'owner');
    const provMode = sso.provisioningMode || 'workspace-only';
    const money = v => v == null ? '' : String(v);

    const receiptHtml = lastReceipt ? `<div class="tsw-receipt">
      <strong>Offboarding receipt for ${esc(lastReceipt.user && lastReceipt.user.name || '')}</strong>
      <div>Audit ID: <code class="tsw-mono">${esc(lastReceipt.auditId || '—')}</code> · ${lastReceipt.idempotent ? 'Idempotent sweep' : 'Account disabled &amp; locked out'}</div>
      <div>Revoked: ${lastReceipt.revoked.credentials} credential(s) · ${lastReceipt.revoked.sseConnections} SSE · ${lastReceipt.revoked.collabSockets} collab WS · ${lastReceipt.revoked.classicRuns + lastReceipt.revoked.v2Stopped} agent run(s) · ${lastReceipt.revoked.remoteNodes} remote node(s) · ${lastReceipt.revoked.gatewayGrants || 0} gateway grant(s) · ${lastReceipt.revoked.toolCredentialsPurged || 0} tool cred(s) · ${lastReceipt.revoked.hotkeysDevices} hotkey/browser device(s) · ${lastReceipt.revoked.anywhereDevices} phone(s) · ${(lastReceipt.revoked.workspaces || []).length} workspace(s)</div>
      ${(lastReceipt.warnings && lastReceipt.warnings.length) ? `<div class="tsw-status warn">Warnings: ${esc(lastReceipt.warnings.join('; '))}</div>` : ''}
    </div>` : '';

    return `<div class="tsw-wrap">
      <div>
        <h2>team</h2>
        <p class="tsw-lead">Production setup checklist, company OpenID Connect sign-in, instant offboarding, backups, and the hub-owned team audit trail.</p>
      </div>

      <!-- 1. Setup Readiness Checklist -->
      <section class="tsw-card">
        <div class="tsw-card-head">
          <div>
            <h3>Deployment &amp; readiness checklist</h3>
            <small>Precious state: ${esc(fmtBytes(backup.sizes && backup.sizes.preciousBytes))} · ${(backup.databases || []).length} SQLite DB(s) · WAL ${backup.walHealthy !== false ? 'healthy' : 'needs checkpoint'}</small>
          </div>
          <button type="button" class="tsw-btn sm" id="tswRefreshStatus">Refresh checks</button>
        </div>
        <div class="tsw-checklist">
          ${(d.checklist || []).map(item => `
            <div class="tsw-check-item">
              <div class="tsw-check-top">
                <span class="tsw-check-label">${esc(item.label)}</span>
                <span class="tsw-pill ${esc(item.status)}">${item.status === 'ok' ? 'Ready' : item.status === 'warn' ? 'Attention' : 'Setup'}</span>
              </div>
              <div class="tsw-check-summary">${esc(item.summary)}</div>
              ${item.detail ? `<div class="tsw-check-detail">${esc(item.detail)}</div>` : ''}
            </div>
          `).join('')}
        </div>
      </section>

      <!-- 2. Zero-DNS Team Address (*.rockfrog.team) -->
      ${renderRelayCardHtml()}

      <!-- 2b. Unified Phone & Laptop Onboarding Card (QR + Android APK + iPhone PWA + Desktop Companion) -->
      ${renderMobileQrCardHtml()}

      <!-- 3. Guided Team Setup Wizard -->
      <section class="tsw-card">
        <div class="tsw-card-head">
          <div>
            <h3>Team setup wizard</h3>
            <small>Atomically configure public domain, isolation mode, OpenID Connect SSO, provisioning mode, and monthly spend limits.</small>
          </div>
        </div>

        <div class="tsw-grid">
          <div class="tsw-field wide">
            <label for="tswPublicUrl">Public HTTPS URL ${d.domain && d.domain.envLocked ? '(pinned by CHATTERING_PUBLIC_URL)' : ''}</label>
            <input id="tswPublicUrl" class="mono" type="url" placeholder="https://chattering.yourcompany.com" value="${esc((d.domain && d.domain.publicUrl) || '')}"${d.domain && d.domain.envLocked ? ' disabled' : ''}>
            <div class="tsw-code-box">
              <span>OIDC Redirect URI:</span>
              <code id="tswRedirectCode">${esc(sso.redirectUri || (location.origin + '/auth/sso/callback'))}</code>
              <button type="button" class="tsw-btn sm" id="tswCopyRedirect">Copy</button>
            </div>
          </div>

          <div class="tsw-field">
            <label for="tswIsolation">Tenant isolation</label>
            <select id="tswIsolation">
              <option value="household"${iso.mode === 'household' ? ' selected' : ''}>Household (shared host permissions)</option>
              <option value="per-person"${iso.mode === 'per-person' ? ' selected' : ''}>Per-person walls (sandboxed non-admins)</option>
            </select>
          </div>

          <div class="tsw-field">
            <label for="tswMonthlyBudget">Default monthly limit ($ est.)</label>
            <input id="tswMonthlyBudget" type="number" min="0" step="1" placeholder="no limit" value="${esc(money(budgets.monthlyPerPerson))}">
          </div>

          <div class="tsw-field wide">
            <label class="tsw-check-row">
              <input id="tswAccountsReq" type="checkbox"${iso.accountsRequired ? ' checked' : ''}>
              <span>Require linked Linux OS accounts for non-owner members (<code>accountsRequired</code>)</span>
            </label>
            <label class="tsw-check-row">
              <input id="tswUnprivHub" type="checkbox"${iso.unprivilegedHub ? ' checked' : ''}${iso.envLocked ? ' disabled' : ''}>
              <span>Unprivileged Hub mode — every person (including owner) runs via isolated OS actor${iso.envLocked ? ' <strong>(locked by CHATTERING_UNPRIVILEGED_HUB=1)</strong>' : ''}</span>
            </label>
          </div>
        </div>

        <hr style="border:none;border-top:1px solid var(--border);margin:2px 0">

        <div class="tsw-grid">
          <div class="tsw-field">
            <label for="tswSsoName">SSO button label</label>
            <input id="tswSsoName" type="text" placeholder="Acme SSO" value="${esc(sso.name || '')}">
          </div>
          <div class="tsw-field">
            <label for="tswSsoIssuer">OIDC issuer URL</label>
            <input id="tswSsoIssuer" class="mono" type="url" placeholder="https://accounts.google.com" value="${esc(sso.issuer || '')}">
          </div>
          <div class="tsw-field">
            <label for="tswSsoClientId">Client ID</label>
            <input id="tswSsoClientId" class="mono" type="text" value="${esc(sso.clientId || '')}">
          </div>
          <div class="tsw-field">
            <label for="tswSsoSecret">Client secret</label>
            <input id="tswSsoSecret" type="password" autocomplete="off" placeholder="${sso.hasClientSecret ? 'saved; leave blank to keep' : 'none (PKCE public client)'}">
          </div>
          <div class="tsw-field">
            <label for="tswSsoDomains">Allowed email domains</label>
            <input id="tswSsoDomains" type="text" placeholder="acme.com, acme.io" value="${esc((sso.allowedDomains || []).join(', '))}">
          </div>
          <div class="tsw-field">
            <label for="tswSsoHours">Session lifetime (hours)</label>
            <input id="tswSsoHours" type="number" min="1" max="720" value="${esc(String(sso.sessionHours || 12))}">
          </div>
          <div class="tsw-field">
            <label for="tswSsoGroupsClaim">Groups claim name</label>
            <input id="tswSsoGroupsClaim" class="mono" type="text" placeholder="groups" value="${esc(sso.groupsClaim || 'groups')}">
          </div>
          <div class="tsw-field">
            <label for="tswSsoAdminGroups">Admin groups</label>
            <input id="tswSsoAdminGroups" type="text" placeholder="chattering-admins, ops" value="${esc((sso.adminGroups || []).join(', '))}">
          </div>
          <div class="tsw-field">
            <label for="tswProvMode">SSO provisioning mode</label>
            <select id="tswProvMode">
              <option value="workspace-only"${provMode === 'workspace-only' ? ' selected' : ''}>workspace-only (Cloud project-envs default)</option>
              <option value="manual-link"${provMode === 'manual-link' ? ' selected' : ''}>manual-link (Admin links Linux OS account)</option>
              <option value="os-account-helper"${provMode === 'os-account-helper' ? ' selected' : ''}>os-account-helper (Invoke safe provisioning hook)</option>
            </select>
          </div>
          <div class="tsw-field" id="tswHelperWrap"${provMode === 'os-account-helper' ? '' : ' hidden'}>
            <label for="tswOsHelper">OS provisioning helper path</label>
            <input id="tswOsHelper" class="mono" type="text" placeholder="/usr/local/sbin/chattering-provision-user" value="${esc(sso.osProvisionHelper || '')}">
          </div>
          <div class="tsw-field wide">
            <label class="tsw-check-row">
              <input id="tswSsoAuto" type="checkbox"${sso.autoProvision ? ' checked' : ''}>
              <span>Auto-provision new teammates on first SSO sign-in</span>
            </label>
            <label class="tsw-check-row">
              <input id="tswSsoSyncGroups" type="checkbox"${sso.syncGroups !== false ? ' checked' : ''}>
              <span>Sync OIDC groups claim into Chattering team groups on every sign-in (keeps GPU nodes &amp; project access fresh)</span>
            </label>
            <label class="tsw-check-row">
              <input id="tswSsoBackchannel" type="checkbox"${sso.backchannelLogout ? ' checked' : ''}>
              <span>Enable OIDC Back-Channel Logout endpoint (<code>${esc(sso.backchannelLogoutUri || '/auth/sso/backchannel-logout')}</code>)</span>
            </label>
          </div>
        </div>

        ${nonOwners.length ? `<div class="tsw-table-wrap"><table class="tsw-table"><thead><tr><th>Person</th><th>Custom monthly limit ($ est.)</th></tr></thead><tbody>${nonOwners.map(u => `<tr><td>${esc(u.name)}</td><td><input class="tsw-person-budget" data-id="${esc(u.id)}" type="number" min="0" step="1" placeholder="use default" value="${esc(money(budgets.people && budgets.people[u.id]))}" style="width:140px;min-height:28px;padding:3px 7px;border:1px solid var(--border-strong);border-radius:4px;background:var(--bg);color:var(--text)"></td></tr>`).join('')}</tbody></table></div>` : ''}

        <div class="tsw-actions">
          <button type="button" id="tswTestSso">Test SSO Discovery</button>
          <button type="button" id="tswSaveWizard" class="primary">Save Team Configuration</button>
          <span id="tswWizardStatus" class="tsw-status ${esc((wizardStatus && wizardStatus.cls) || (ssoProbeState && (ssoProbeState.ok ? 'ok' : 'error')) || '')}">${esc((wizardStatus && wizardStatus.text) || (ssoProbeState && ssoProbeState.message) || '')}</span>
        </div>
      </section>

      <!-- 3. Team Roster & One-Click Instant Offboarding -->
      <section class="tsw-card">
        <div class="tsw-card-head">
          <div>
            <h3>Team roster &amp; instant offboarding</h3>
            <small>${users.filter(u => !u.disabled).length} active · ${users.filter(u => u.disabled).length} disabled</small>
          </div>
        </div>
        ${receiptHtml}
        <div class="tsw-table-wrap">
          <table class="tsw-table">
            <thead><tr><th>Member</th><th>Role</th><th>Groups</th><th>Account / Provisioning</th><th>Actions</th></tr></thead>
            <tbody>
              ${users.map(u => `<tr>
                <td><strong>${esc(u.name)}</strong>${u.sso && u.sso.email ? `<div class="tsw-mono" style="color:var(--text-dim)">${esc(u.sso.email)}</div>` : ''}</td>
                <td>${esc(u.role)}</td>
                <td><div class="tsw-tags">${(u.groups || []).length ? u.groups.map(g => `<span class="tsw-tag">${esc(g)}</span>`).join('') : '<span style="color:var(--text-dim)">—</span>'}</div></td>
                <td>${provBadge(u)}${u.sso && u.sso.provisioningMessage ? `<div style="font-size:11px;color:var(--text-dim);margin-top:3px">${esc(u.sso.provisioningMessage)}</div>` : ''}</td>
                <td>${u.role === 'owner'
                  ? '<span style="color:var(--text-dim);font-size:12px">Owner (protected)</span>'
                  : `<div style="display:flex;gap:6px;flex-wrap:wrap">
                      ${!u.disabled ? `<button type="button" class="tsw-btn sm tsw-revoke-sess" data-id="${esc(u.id)}">Revoke sessions</button>` : ''}
                      <button type="button" class="tsw-btn sm danger tsw-offboard-btn" data-id="${esc(u.id)}">${u.disabled ? 'Sweep / Destroy…' : 'Offboard…'}</button>
                    </div>`}</td>
              </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </section>

      <!-- 4. Team Audit Log -->
      <section class="tsw-card">
        <div class="tsw-card-head">
          <div>
            <h3>Team audit log</h3>
            <small>${auditData.total || 0} matching event(s) · append-only 0600 JSONL with automatic secret scrubbing</small>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <a class="tsw-btn sm" style="text-decoration:none;display:inline-flex;align-items:center" href="${esc(exportUrl('json'))}" download>Download JSON</a>
            <a class="tsw-btn sm" style="text-decoration:none;display:inline-flex;align-items:center" href="${esc(exportUrl('csv'))}" download>Download CSV</a>
          </div>
        </div>

        <div class="tsw-filter-bar">
          <input id="tswAuditQuery" type="text" placeholder="Search actor, target, action, IP…" value="${esc(auditFilters.q)}">
          <select id="tswAuditAction">
            <option value=""${!auditFilters.actionPrefix ? ' selected' : ''}>All actions</option>
            <option value="sso."${auditFilters.actionPrefix === 'sso.' ? ' selected' : ''}>SSO (sso.*)</option>
            <option value="user."${auditFilters.actionPrefix === 'user.' ? ' selected' : ''}>Users &amp; offboarding (user.*)</option>
            <option value="team."${auditFilters.actionPrefix === 'team.' ? ' selected' : ''}>Team setup (team.*)</option>
            <option value="team_relay."${auditFilters.actionPrefix === 'team_relay.' ? ' selected' : ''}>Team relay (team_relay.*)</option>
            <option value="remote_node."${auditFilters.actionPrefix === 'remote_node.' ? ' selected' : ''}>Remote nodes</option>
            <option value="project_env."${auditFilters.actionPrefix === 'project_env.' ? ' selected' : ''}>Project envs &amp; secrets</option>
            <option value="ai_gateway."${auditFilters.actionPrefix === 'ai_gateway.' ? ' selected' : ''}>Company AI gateway</option>
            <option value="tool_cred."${auditFilters.actionPrefix === 'tool_cred.' ? ' selected' : ''}>Tool credentials</option>
            <option value="ai_services."${auditFilters.actionPrefix === 'ai_services.' ? ' selected' : ''}>AI services</option>
            <option value="team_connector."${auditFilters.actionPrefix === 'team_connector.' ? ' selected' : ''}>Company connectors</option>
            <option value="team_system."${auditFilters.actionPrefix === 'team_system.' ? ' selected' : ''}>Team automations</option>
            <option value="team_webhook."${auditFilters.actionPrefix === 'team_webhook.' ? ' selected' : ''}>Inbound webhooks</option>
            <option value="auth."${auditFilters.actionPrefix === 'auth.' ? ' selected' : ''}>Auth failures</option>
          </select>
          <select id="tswAuditOk">
            <option value=""${auditFilters.ok === '' ? ' selected' : ''}>Any outcome</option>
            <option value="true"${auditFilters.ok === 'true' ? ' selected' : ''}>Success only</option>
            <option value="false"${auditFilters.ok === 'false' ? ' selected' : ''}>Failures only</option>
          </select>
          <button type="button" class="tsw-btn sm" id="tswAuditApply">Filter</button>
        </div>

        <div class="tsw-table-wrap">
          <table class="tsw-table">
            <thead><tr><th>Time</th><th>Action</th><th>Actor</th><th>Target</th><th>IP</th><th>Status</th><th>Details</th></tr></thead>
            <tbody>
              ${(auditData.entries && auditData.entries.length)
                ? auditData.entries.map(ev => `<tr>
                    <td class="tsw-mono" style="white-space:nowrap">${esc(fmtTime(ev.ts))}</td>
                    <td class="tsw-mono">${esc(ev.action)}</td>
                    <td>${esc(ev.actorName || ev.actorId || '—')}</td>
                    <td class="tsw-mono">${esc([ev.targetType, ev.targetId].filter(Boolean).join(':') || '—')}</td>
                    <td class="tsw-mono">${esc(ev.ip || '—')}</td>
                    <td><span class="tsw-pill ${ev.ok ? 'ok' : 'error'}">${ev.ok ? 'OK' : 'FAIL'}</span></td>
                    <td style="max-width:280px;word-break:break-word">${esc(summarizeDetail(ev.detail))}</td>
                  </tr>`).join('')
                : `<tr><td colspan="7" style="color:var(--text-dim);text-align:center;padding:14px">No audit events recorded yet matching the current filter.</td></tr>`}
            </tbody>
          </table>
        </div>
      </section>
    </div>${renderModalHtml()}`;
  }

  function collectWizardPayload(root) {
    const q = sel => root.querySelector(sel);
    const amount = v => (v === '' || v == null ? null : Number(v));
    const peopleBudgets = {};
    root.querySelectorAll('.tsw-person-budget').forEach(inp => {
      if (inp.value !== '') peopleBudgets[inp.dataset.id] = Number(inp.value);
    });
    const secretVal = q('#tswSsoSecret').value;
    const payload = {
      isolation: q('#tswIsolation').value,
      accountsRequired: q('#tswAccountsReq').checked,
      budgets: {
        monthlyPerPerson: amount(q('#tswMonthlyBudget').value),
        people: peopleBudgets,
      },
      sso: {
        name: q('#tswSsoName').value.trim(),
        issuer: q('#tswSsoIssuer').value.trim(),
        clientId: q('#tswSsoClientId').value.trim(),
        ...(secretVal ? { clientSecret: secretVal } : {}),
        allowedDomains: splitList(q('#tswSsoDomains').value),
        autoProvision: q('#tswSsoAuto').checked,
        syncGroups: q('#tswSsoSyncGroups').checked,
        groupsClaim: q('#tswSsoGroupsClaim').value.trim() || 'groups',
        adminGroups: splitList(q('#tswSsoAdminGroups').value),
        sessionHours: Number(q('#tswSsoHours').value) || 12,
        provisioningMode: q('#tswProvMode').value,
        osProvisionHelper: (q('#tswOsHelper') && q('#tswOsHelper').value.trim()) || '',
        backchannelLogout: q('#tswSsoBackchannel').checked,
      },
    };
    if (!(setupData && setupData.domain && setupData.domain.envLocked)) {
      payload.publicUrl = q('#tswPublicUrl').value.trim();
    }
    if (!(setupData && setupData.isolation && setupData.isolation.envLocked)) {
      payload.unprivilegedHub = q('#tswUnprivHub').checked;
    }
    return payload;
  }

  function paintInto(root) {
    activeRoot = root;
    root.innerHTML = renderBodyHtml();
    bindEvents(root);
  }

  function bindEvents(root) {
    const q = sel => root.querySelector(sel);
    const reload = q('#tswReload');
    if (reload) reload.onclick = () => loadAll({ force: true, refresh: true });

    const refreshBtn = q('#tswRefreshStatus');
    if (refreshBtn) refreshBtn.onclick = () => loadAll({ force: true, refresh: true });

    // Unified Phone & Laptop QR card handlers
    const toggleApkBtn = q('#tswQrToggleApk');
    if (toggleApkBtn) {
      toggleApkBtn.onclick = () => {
        mobileQrShowApk = !mobileQrShowApk;
        paintInto(root);
      };
    }

    const copyHubBtn = q('#tswCopyHubUrl');
    if (copyHubBtn) {
      copyHubBtn.onclick = () => {
        const txt = (mobileQrData && mobileQrData.hubUrl) || (typeof location !== 'undefined' && location.origin) || '';
        if (navigator.clipboard && navigator.clipboard.writeText && txt) {
          navigator.clipboard.writeText(txt).then(() => {
            copyHubBtn.textContent = 'Copied';
            setTimeout(() => { copyHubBtn.textContent = 'Copy Hub URL'; }, 1500);
          }).catch(() => {});
        }
      };
    }

    const copyCompBtn = q('#tswCopyCompanion');
    if (copyCompBtn) {
      copyCompBtn.onclick = () => {
        const txt = (q('#tswCompanionCmd') && q('#tswCompanionCmd').textContent) || '';
        if (navigator.clipboard && navigator.clipboard.writeText && txt) {
          navigator.clipboard.writeText(txt).then(() => {
            copyCompBtn.textContent = 'Copied';
            setTimeout(() => { copyCompBtn.textContent = 'Copy'; }, 1500);
          }).catch(() => {});
        }
      };
    }

    const toggleNpxBtn = q('#tswToggleNpx');
    if (toggleNpxBtn) {
      toggleNpxBtn.onclick = () => {
        mobileQrUseNpx = !mobileQrUseNpx;
        paintInto(root);
      };
    }

    // Zero-DNS Team Relay card handlers
    const copyRelayBtn = q('#tswCopyRelayUrl');
    if (copyRelayBtn) {
      copyRelayBtn.onclick = () => {
        const txt = (q('#tswRelayPublicUrl') && q('#tswRelayPublicUrl').textContent) || '';
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(txt).then(() => {
            copyRelayBtn.textContent = 'Copied';
            setTimeout(() => { copyRelayBtn.textContent = 'Copy'; }, 1500);
          }).catch(() => {});
        }
      };
    }

    const syncRelayDraft = () => {
      const slugIn = q('#tswRelaySlug');
      const urlIn = q('#tswRelayUrl');
      const invIn = q('#tswRelayInvite');
      if (slugIn) relayDraft.slug = slugIn.value;
      if (urlIn) relayDraft.relayUrl = urlIn.value;
      if (invIn) relayDraft.inviteCode = invIn.value;
    };

    const claimBtn = q('#tswRelayClaim');
    const runClaim = async () => {
      syncRelayDraft();
      const slug = (relayDraft.slug || '').trim().toLowerCase();
      if (!slug) {
        relayStatus = { cls: 'error', text: 'Enter a team slug (e.g. acme).' };
        paintInto(root);
        return;
      }
      relayBusy = true;
      confirmRelease = false;
      relayStatus = { cls: '', text: 'Claiming address and opening encrypted tunnel…' };
      paintInto(root);
      try {
        const payload = { slug };
        if (relayDraft.relayUrl && relayDraft.relayUrl.trim()) payload.relayUrl = relayDraft.relayUrl.trim();
        if (relayDraft.inviteCode && relayDraft.inviteCode.trim()) payload.inviteCode = relayDraft.inviteCode.trim();
        const res = await fetchJson('/api/team/relay/claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        relayData = res.relay || relayData;
        relayDraft = { slug: '', relayUrl: '', inviteCode: '' };
        relayStatus = { cls: 'ok', text: `✓ Claimed ${relayData.publicUrl}` };
        if (typeof toast === 'function') toast(`Claimed ${relayData.publicUrl}`);
        relayBusy = false;
        await loadAll({ force: true });
      } catch (e) {
        relayBusy = false;
        relayStatus = { cls: 'error', text: '✗ ' + e.message };
        paintInto(root);
      }
    };
    if (claimBtn) claimBtn.onclick = runClaim;
    const slugInput = q('#tswRelaySlug');
    if (slugInput) {
      slugInput.oninput = syncRelayDraft;
      slugInput.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); runClaim(); } };
    }

    const reconnectBtn = q('#tswRelayReconnect');
    if (reconnectBtn) {
      reconnectBtn.onclick = async () => {
        relayBusy = true;
        confirmRelease = false;
        relayStatus = { cls: '', text: 'Reconnecting encrypted tunnel…' };
        paintInto(root);
        try {
          const res = await fetchJson('/api/team/relay/claim', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reconnect: true }),
          });
          relayData = res.relay || relayData;
          relayStatus = { cls: 'ok', text: '✓ Tunnel connected' };
          relayBusy = false;
          await loadAll();
        } catch (e) {
          relayBusy = false;
          relayStatus = { cls: 'error', text: '✗ ' + e.message };
          paintInto(root);
        }
      };
    }

    const disconnectBtn = q('#tswRelayDisconnect');
    if (disconnectBtn) {
      disconnectBtn.onclick = async () => {
        relayBusy = true;
        confirmRelease = false;
        relayStatus = { cls: '', text: 'Disconnecting tunnel…' };
        paintInto(root);
        try {
          const res = await fetchJson('/api/team/relay/disconnect', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ release: false }),
          });
          relayData = res.relay || relayData;
          relayStatus = { cls: 'ok', text: 'Tunnel paused (address kept).' };
          relayBusy = false;
          await loadAll();
        } catch (e) {
          relayBusy = false;
          relayStatus = { cls: 'error', text: '✗ ' + e.message };
          paintInto(root);
        }
      };
    }

    const releaseBtn = q('#tswRelayRelease');
    if (releaseBtn) {
      releaseBtn.onclick = () => {
        confirmRelease = true;
        relayStatus = { cls: 'warn', text: 'Releasing gives up this address so another team can claim it.' };
        paintInto(root);
      };
    }
    const releaseCancelBtn = q('#tswRelayReleaseCancel');
    if (releaseCancelBtn) {
      releaseCancelBtn.onclick = () => {
        confirmRelease = false;
        relayStatus = null;
        paintInto(root);
      };
    }
    const releaseConfirmBtn = q('#tswRelayReleaseConfirm');
    if (releaseConfirmBtn) {
      releaseConfirmBtn.onclick = async () => {
        relayBusy = true;
        relayStatus = { cls: '', text: 'Releasing address…' };
        paintInto(root);
        try {
          const res = await fetchJson('/api/team/relay/disconnect', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ release: true }),
          });
          relayData = res.relay || relayData;
          confirmRelease = false;
          relayStatus = { cls: 'ok', text: 'Address released.' };
          if (typeof toast === 'function') toast('Team relay address released');
          relayBusy = false;
          await loadAll();
        } catch (e) {
          relayBusy = false;
          relayStatus = { cls: 'error', text: '✗ ' + e.message };
          paintInto(root);
        }
      };
    }

    const copyBtn = q('#tswCopyRedirect');
    if (copyBtn) {
      copyBtn.onclick = () => {
        const txt = q('#tswRedirectCode').textContent || '';
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(txt).then(() => { copyBtn.textContent = 'Copied'; setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1500); }).catch(() => {});
        }
      };
    }

    const provSel = q('#tswProvMode');
    if (provSel) {
      provSel.onchange = () => {
        const wrap = q('#tswHelperWrap');
        if (wrap) wrap.hidden = provSel.value !== 'os-account-helper';
      };
    }

    const testBtn = q('#tswTestSso');
    if (testBtn) {
      testBtn.onclick = async () => {
        const issuer = (q('#tswSsoIssuer').value || '').trim();
        const statusEl = q('#tswWizardStatus');
        statusEl.className = 'tsw-status';
        statusEl.textContent = 'Probing OIDC discovery & JWKS…';
        try {
          const r = await fetchJson('/api/team/sso/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ issuer }),
          });
          const algs = (r.supportedAlgorithms || []).slice(0, 4).join(', ');
          ssoProbeState = { ok: true, message: `✓ ${r.issuer} · ${r.keyCount} signing key(s)${algs ? ' (' + algs + ')' : ''} · ${r.latencyMs} ms` };
          wizardStatus = { cls: 'ok', text: ssoProbeState.message };
          statusEl.className = 'tsw-status ok';
          statusEl.textContent = ssoProbeState.message;
        } catch (e) {
          ssoProbeState = { ok: false, message: '✗ ' + e.message };
          wizardStatus = { cls: 'error', text: ssoProbeState.message };
          statusEl.className = 'tsw-status error';
          statusEl.textContent = ssoProbeState.message;
        }
      };
    }

    const saveBtn = q('#tswSaveWizard');
    if (saveBtn) {
      saveBtn.onclick = async () => {
        const statusEl = q('#tswWizardStatus');
        statusEl.className = 'tsw-status';
        statusEl.textContent = 'Verifying and saving…';
        saveBtn.disabled = true;
        try {
          const payload = collectWizardPayload(root);
          const res = await fetchJson('/api/team/setup-wizard', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          setupData = res.setupStatus || setupData;
          const warnTxt = res.warnings && res.warnings.length ? ' (' + res.warnings.join('; ') + ')' : '';
          wizardStatus = { cls: 'ok', text: '✓ Team configuration saved' + warnTxt };
          if (typeof toast === 'function') toast('Team configuration saved');
          await loadAudit();
          paintInto(root);
        } catch (e) {
          wizardStatus = { cls: 'error', text: '✗ ' + e.message };
          statusEl.className = 'tsw-status error';
          statusEl.textContent = '✗ ' + e.message;
          saveBtn.disabled = false;
        }
      };
    }

    root.querySelectorAll('.tsw-revoke-sess').forEach(btn => {
      btn.onclick = async () => {
        const uid = btn.dataset.id;
        btn.disabled = true;
        try {
          const r = await fetchJson('/api/team/sessions/revoke', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId: uid }),
          });
          if (typeof toast === 'function') toast(`Revoked ${r.credentialsRevoked} session(s)`);
          await loadAll({ force: true });
        } catch (e) {
          if (typeof errToast === 'function') errToast(e.message);
          btn.disabled = false;
        }
      };
    });

    root.querySelectorAll('.tsw-offboard-btn').forEach(btn => {
      btn.onclick = () => {
        const uid = btn.dataset.id;
        const target = (setupData && setupData.users || []).find(u => u.id === uid);
        if (!target) return;
        offboardTarget = target;
        paintInto(root);
        const reasonInput = root.querySelector('#tswOffboardReason');
        if (reasonInput) reasonInput.focus();
      };
    });

    // Modal handlers
    const backdrop = q('#tswOffboardBackdrop');
    if (backdrop) {
      const closeModal = () => { offboardTarget = null; paintInto(root); };
      backdrop.onclick = e => { if (e.target === backdrop) closeModal(); };
      const cancelBtn = q('#tswOffboardCancel');
      if (cancelBtn) cancelBtn.onclick = closeModal;
      backdrop.onkeydown = e => { if (e.key === 'Escape') { e.preventDefault(); closeModal(); } };
      const confirmBtn = q('#tswOffboardConfirm');
      if (confirmBtn) {
        confirmBtn.onclick = async () => {
          confirmBtn.disabled = true;
          const errEl = q('#tswOffboardErr');
          if (errEl) errEl.textContent = '';
          try {
            const receipt = await fetchJson('/api/team/offboard', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                userId: offboardTarget.id,
                reason: (q('#tswOffboardReason') && q('#tswOffboardReason').value) || '',
                destroyWorkspaces: Boolean(q('#tswOffboardDestroyWs') && q('#tswOffboardDestroyWs').checked),
                purgeToolCredentials: Boolean(q('#tswOffboardPurgeCreds') && q('#tswOffboardPurgeCreds').checked),
              }),
            });
            lastReceipt = receipt;
            offboardTarget = null;
            if (typeof toast === 'function') toast(`${receipt.user.name} offboarded`);
            await loadAll({ force: true });
          } catch (e) {
            if (errEl) errEl.textContent = e.message;
            confirmBtn.disabled = false;
          }
        };
      }
    }

    // Audit filters
    const applyAudit = async () => {
      auditFilters.q = (q('#tswAuditQuery') && q('#tswAuditQuery').value.trim()) || '';
      auditFilters.actionPrefix = (q('#tswAuditAction') && q('#tswAuditAction').value) || '';
      auditFilters.ok = (q('#tswAuditOk') && q('#tswAuditOk').value) || '';
      await loadAudit();
      paintInto(root);
    };
    const applyBtn = q('#tswAuditApply');
    if (applyBtn) applyBtn.onclick = applyAudit;
    const qInput = q('#tswAuditQuery');
    if (qInput) qInput.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); applyAudit(); } };
    const aSel = q('#tswAuditAction');
    if (aSel) aSel.onchange = applyAudit;
    const oSel = q('#tswAuditOk');
    if (oSel) oSel.onchange = applyAudit;
  }

  window.TeamSetupUI = {
    paneHtml() {
      return '<div id="tswMount">' + renderBodyHtml() + '</div>';
    },
    bindPane(root) {
      const mount = root.querySelector('#tswMount') || root;
      activeRoot = mount;
      bindEvents(mount);
      loadAll();
    },
  };
})();
