/* companion-download-ui.js — OS-auto-detected One-Click Chattering Companion
 * Download & Deep-Link UI helper shared across Hosted Hub, Settings → Team,
 * and Settings → Compute Nodes (design/135).
 *
 * Non-technical users see ONLY crisp native download buttons + "Already
 * installed? Open Companion" (`chattering-companion://connect?hub=...`).
 * CLI commands stay neatly tucked inside a collapsed `<details>` toggle.
 */
(function (root) {
  'use strict';

  const DEFAULT_DOWNLOAD_BASE = 'https://github.com/MaximeRivest/chattering/releases/download/companion-latest';

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeHubOrigin(rawHub) {
    const fallback = (typeof location !== 'undefined' && location && location.origin) || '';
    const candidate = String(rawHub || fallback || '').trim();
    if (!candidate) return '';
    try {
      const u = new URL(candidate);
      if ((u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password) {
        return u.origin;
      }
    } catch {}
    return '';
  }

  function resolveDownloadBase(rawBase, settingsObj) {
    const fromArg = String(rawBase || '').trim();
    const fromSettings = settingsObj && typeof settingsObj.companionDownloadBase === 'string'
      ? settingsObj.companionDownloadBase.trim()
      : (typeof settingsState !== 'undefined' && settingsState && typeof settingsState.companionDownloadBase === 'string'
          ? settingsState.companionDownloadBase.trim()
          : '');
    const candidate = fromArg || fromSettings || DEFAULT_DOWNLOAD_BASE;
    try {
      const u = new URL(candidate);
      if ((u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password) {
        return candidate.replace(/\/+$/, '');
      }
    } catch {}
    return DEFAULT_DOWNLOAD_BASE;
  }

  function detectClientOs(navObj) {
    const nav = navObj || (typeof navigator !== 'undefined' ? navigator : {});
    const uadPlat = nav && nav.userAgentData && typeof nav.userAgentData.platform === 'string'
      ? nav.userAgentData.platform
      : '';
    const plat = String(uadPlat || (nav && nav.platform) || '');
    const ua = String((nav && nav.userAgent) || '');
    const combined = `${plat} ${ua}`;

    const isIos = /iphone|ipad|ipod/i.test(ua);
    const isAndroid = /android/i.test(ua);

    if (!isIos && /mac|darwin/i.test(combined)) {
      return {
        os: 'mac',
        arch: 'arm64',
        label: 'Mac',
        primaryKey: 'macArm64',
        isMobile: false,
      };
    }
    if (/win/i.test(plat) || /windows/i.test(ua)) {
      return {
        os: 'win',
        arch: 'x64',
        label: 'Windows',
        primaryKey: 'winX64',
        isMobile: false,
      };
    }
    if (!isAndroid && /linux|x11|cros/i.test(combined)) {
      const isArm = /arm64|aarch64/i.test(combined);
      return {
        os: 'linux',
        arch: isArm ? 'arm64' : 'x64',
        label: 'Linux',
        primaryKey: isArm ? 'linuxArm64' : 'linuxX64',
        isMobile: false,
      };
    }
    return {
      os: 'mac',
      arch: 'arm64',
      label: 'Mac',
      primaryKey: 'macArm64',
      isMobile: isIos || isAndroid,
    };
  }

  function buildDownloadCatalog({
    hubUrl = '',
    downloadBase = '',
    downloads = null,
    deepLink = '',
    command = '',
    npxCommand = '',
    navigatorObj = null,
    settingsObj = null,
  } = {}) {
    const origin = safeHubOrigin(hubUrl);
    const base = resolveDownloadBase(downloadBase, settingsObj);
    const dl = (downloads && typeof downloads === 'object') ? downloads : {};
    const detected = detectClientOs(navigatorObj);

    const items = {
      macArm64: {
        key: 'macArm64',
        os: 'mac',
        arch: 'arm64',
        shortLabel: 'Mac (Apple Silicon)',
        buttonLabel: 'Download Chattering Companion for Mac',
        filename: 'Chattering-Companion-mac-arm64.dmg',
        url: dl.macArm64 || `${base}/Chattering-Companion-mac-arm64.dmg`,
      },
      macX64: {
        key: 'macX64',
        os: 'mac',
        arch: 'x64',
        shortLabel: 'Mac (Intel)',
        buttonLabel: 'Download Chattering Companion for Mac (Intel)',
        filename: 'Chattering-Companion-mac-x64.dmg',
        url: dl.macX64 || `${base}/Chattering-Companion-mac-x64.dmg`,
      },
      winX64: {
        key: 'winX64',
        os: 'win',
        arch: 'x64',
        shortLabel: 'Windows',
        buttonLabel: 'Download Chattering Companion for Windows',
        filename: 'Chattering-Companion-win-x64.exe',
        url: dl.winX64 || `${base}/Chattering-Companion-win-x64.exe`,
      },
      linuxX64: {
        key: 'linuxX64',
        os: 'linux',
        arch: 'x64',
        shortLabel: 'Linux',
        buttonLabel: 'Download Chattering Companion for Linux',
        filename: 'Chattering-Companion-linux-x64.tar.gz',
        url: dl.linuxX64 || `${base}/Chattering-Companion-linux-x64.tar.gz`,
      },
      linuxArm64: {
        key: 'linuxArm64',
        os: 'linux',
        arch: 'arm64',
        shortLabel: 'Linux (ARM64)',
        buttonLabel: 'Download Chattering Companion for Linux (ARM64)',
        filename: 'Chattering-Companion-linux-arm64.tar.gz',
        url: dl.linuxArm64 || `${base}/Chattering-Companion-linux-arm64.tar.gz`,
      },
    };

    const primary = items[detected.primaryKey] || items.macArm64;
    const order = ['macArm64', 'macX64', 'winX64', 'linuxX64', 'linuxArm64'].filter(k => k !== primary.key);
    const others = order.map(k => items[k]);

    const resolvedDeepLink = (deepLink && /^chattering-companion:\/\//i.test(deepLink))
      ? deepLink
      : (origin ? `chattering-companion://connect?hub=${encodeURIComponent(origin)}` : 'chattering-companion://connect');

    const cliCommand = command || (origin ? `chattering companion --hub ${origin}` : 'chattering companion');
    const resolvedNpx = npxCommand || (origin ? `npx --yes github:MaximeRivest/chattering companion --hub ${origin}` : 'npx --yes github:MaximeRivest/chattering companion');

    return {
      hubUrl: origin,
      downloadBase: base,
      detected,
      primary,
      others,
      items,
      deepLink: resolvedDeepLink,
      cliCommand,
      npxCommand: resolvedNpx,
    };
  }

  function renderDownloadHtml(opts = {}) {
    const cat = buildDownloadCatalog(opts);
    const btnCls = opts.btnClass || 'cdl-btn';
    const primaryCls = opts.primaryBtnClass || `${btnCls} primary`;
    const secondaryCls = opts.secondaryBtnClass || btnCls;
    const smBtnCls = opts.smBtnClass || `${btnCls} sm`;
    const detailsCls = opts.detailsClass || 'cdl-cli-details';
    const codeBoxCls = opts.codeBoxClass || 'cdl-code-box';
    const summaryLabel = opts.summaryLabel || 'For developers: run via CLI';
    const openLabel = opts.openLabel || 'Already installed? Open Companion';
    const shownCmd = opts.useNpx ? cat.npxCommand : cat.cliCommand;
    const copyAttr = opts.copyAttr ? ` ${opts.copyAttr}="${esc(shownCmd)}"` : '';
    const cliCodeIdAttr = opts.cliCodeId ? ` id="${esc(opts.cliCodeId)}"` : '';
    const copyBtnIdAttr = opts.copyBtnId ? ` id="${esc(opts.copyBtnId)}"` : '';
    const toggleNpxHtml = opts.showNpxToggle
      ? `<button type="button" class="${esc(smBtnCls)}"${opts.toggleNpxBtnId ? ` id="${esc(opts.toggleNpxBtnId)}"` : ''} data-companion-toggle-npx="1">${opts.useNpx ? 'Use chattering CLI' : 'Use npx'}</button>`
      : '';

    const otherLinksHtml = cat.others.map(item =>
      `<a class="cdl-os-link" data-companion-download="${esc(item.key)}" data-companion-os="${esc(item.os)}" href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">${esc(item.shortLabel)}</a>`
    ).join('<span class="cdl-sep" aria-hidden="true">·</span>');

    return `<div class="cdl-wrap" data-companion-download-ui="1" data-detected-os="${esc(cat.detected.os)}">
      <div class="cdl-actions">
        <a class="${esc(primaryCls)}" data-companion-download="primary" data-companion-os="${esc(cat.primary.os)}" data-companion-key="${esc(cat.primary.key)}" href="${esc(cat.primary.url)}" target="_blank" rel="noopener noreferrer">${esc(cat.primary.buttonLabel)}</a>
        <a class="${esc(secondaryCls)}" data-companion-open-link="1" href="${esc(cat.deepLink)}">${esc(openLabel)}</a>
        ${opts.extraActionsHtml || ''}
      </div>
      <div class="cdl-others">
        <span class="cdl-others-label">Other platforms:</span>
        ${otherLinksHtml}
      </div>
      <details class="${esc(detailsCls)}" data-companion-cli-details="1">
        <summary>${esc(summaryLabel)}</summary>
        <div class="cdl-cli-body">
          <div class="${esc(codeBoxCls)}">
            <code${cliCodeIdAttr} title="${esc(shownCmd)}">${esc(shownCmd)}</code>
            <button type="button" class="${esc(smBtnCls)}"${copyBtnIdAttr}${copyAttr} data-companion-copy="${esc(shownCmd)}">Copy</button>
            ${toggleNpxHtml}
          </div>
          ${opts.extraCliHtml || ''}
        </div>
      </details>
    </div>`;
  }

  const api = {
    DEFAULT_DOWNLOAD_BASE,
    detectClientOs,
    resolveDownloadBase,
    buildDownloadCatalog,
    renderDownloadHtml,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.CompanionDownloadUI = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
