'use strict';
// web-watcher.js — General Arbitrary Website & Web-App Harvester via `agent-browser` (design/118).
//
// Lets Chattering watch ANY logged-in website or web app (Prolific study chat,
// Shopify admin events/orders, locked-down Slack workspaces, corporate webmail,
// X, dashboards, forums) using the user's real everyday Chromium profile via
// agent-browser's private Unix sockets (`$XDG_RUNTIME_DIR/agent-browser[-host]/control.sock`).
//
// Zero-distraction invisible execution:
//   Uses Chromium CDP `Target.createTarget({ url: 'about:blank', hidden: true })`
//   through `agent-browser`'s browser-scoped CDP channel. Hidden targets have NO
//   browser window and NEVER appear in any tab strip (including VerticalTabs), so
//   they cannot flash tabs, steal keyboard focus, or trigger Wayland/Niri workspace
//   switches — while sharing 100% of the everyday profile's cookies and storage.
//   Before navigation we configure a desktop viewport (`Emulation.setDeviceMetricsOverride`),
//   drive `requestAnimationFrame` via `setTimeout(16)` (hidden targets have no
//   display vsync), and silence `window.focus`/dialogs/media/OS Notifications.
//   Visible tabs are NEVER opened unless `allowVisibleTab: true` is explicitly opted in.
//
// Two clean strategies:
//   1. `periodic_check` — opens an invisible hidden target, waits for settle/selector,
//      detects login redirects (`needs_signin`), runs deterministic `extractJs` or
//      built-in smart text-diff extraction, emits new items, and closes the hidden target.
//   2. `keep_open` — keeps a dedicated invisible hidden target alive for real-time
//      SPAs (e.g. Prolific study chat), captures silent Web Notifications +
//      document.title badge transitions, and drains buffered live events on every poll.
//
// Runs inside the person's own OS account (person-ops.js 'connector'), so Unix
// socket permissions enforce complete account isolation.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_TIMEOUT_MS = 30000;
const OWNER_TAG = 'chattering-web-watcher';

// Curated starter presets (100% editable by the user or an AI agent).
const WEB_PRESETS = Object.freeze({
  prolific_messages: {
    label: 'Prolific — Study Messages & Chat',
    url: 'https://app.prolific.com/messages',
    strategy: 'keep_open',
    loginUrlPattern: '/login|/auth|auth.prolific',
    pollIntervalSec: 60,
    extractJs: `(() => {
  const items = [];
  const rows = document.querySelectorAll('[data-testid*="message"], [class*="message"], [class*="thread"], [role="listitem"], li');
  for (const el of rows) {
    const txt = (el.innerText || '').trim();
    if (!txt || txt.length < 8) continue;
    const lines = txt.split(/\\n+/).map(s => s.trim()).filter(Boolean);
    const sender = lines[0] || 'Prolific';
    const body = lines.slice(1).join(' — ') || txt;
    const link = el.querySelector('a[href]')?.href || location.href;
    items.push({
      dedupeKey: 'prolific:' + sender.slice(0, 60) + ':' + body.slice(0, 120),
      threadId: 'prolific:' + sender.slice(0, 60),
      sender,
      title: 'Prolific message · ' + sender.slice(0, 60),
      body: body.slice(0, 2000),
      url: link,
    });
  }
  return items.slice(0, 30);
})()`,
  },
  shopify_events: {
    label: 'Shopify Admin — Orders & Store Events',
    url: 'https://admin.shopify.com/',
    strategy: 'periodic_check',
    loginUrlPattern: 'accounts.shopify.com|/login',
    pollIntervalSec: 180,
    extractJs: `(() => {
  const items = [];
  const rows = document.querySelectorAll('tr, [class*="IndexTable-TableRow"], [class*="Timeline"], [role="row"]');
  for (const el of rows) {
    const txt = (el.innerText || '').replace(/\\s+/g, ' ').trim();
    if (!txt || txt.length < 12) continue;
    const link = el.querySelector('a[href]')?.href || location.href;
    items.push({
      dedupeKey: 'shopify:' + txt.slice(0, 140),
      threadId: 'shopify:' + (link.split('?')[0] || location.pathname),
      sender: 'Shopify',
      title: txt.slice(0, 110),
      body: txt.slice(0, 2000),
      url: link,
    });
  }
  return items.slice(0, 30);
})()`,
  },
  slack_web: {
    label: 'Slack Web (Zero-Admin Browser Mode)',
    url: 'https://app.slack.com/client',
    strategy: 'keep_open',
    loginUrlPattern: '/signin|/ssb/signin',
    pollIntervalSec: 60,
    extractJs: `(() => {
  const items = [];
  const unread = document.querySelectorAll('.p-channel_sidebar__channel--unread, [data-qa*="unread"], [aria-label*="unread"]');
  for (const ch of unread) {
    const rawName = (ch.innerText || ch.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
    const name = rawName.replace(/\\s+\\d+\\s*$/, '').trim();
    if (!name) continue;
    items.push({
      dedupeKey: 'slackweb:unread:' + name.toLowerCase().slice(0, 80),
      threadId: 'slackweb:' + name.slice(0, 80),
      channel: name.slice(0, 80),
      sender: 'Slack Web',
      title: 'Unread in ' + name.slice(0, 80),
      body: 'Unread activity in ' + name,
      url: location.href,
    });
  }
  const msgs = document.querySelectorAll('[data-qa="virtual-list-item"], .c-message_kit__background');
  for (const m of [...msgs].slice(-25)) {
    const sender = (m.querySelector('[data-qa="message_sender_name"]')?.innerText || '').trim();
    const text = (m.querySelector('[data-qa="message-text"], .p-rich_text_section')?.innerText || '').trim();
    const ts = m.getAttribute('data-item-key') || '';
    if (!text) continue;
    const stableText = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 100);
    items.push({
      dedupeKey: 'slackweb:msg:' + (/^[0-9.]+$/.test(ts) ? ts : (sender.toLowerCase() + ':' + stableText)),
      threadId: 'slackweb:' + (document.title || 'channel').slice(0, 60),
      channel: (document.title || 'Slack').replace(/\\s*\\|\\s*Slack.*$/i, '').trim(),
      sender: sender || 'Slack',
      title: (sender ? sender + ': ' : '') + text.slice(0, 100),
      body: text.slice(0, 2500),
      url: location.href,
    });
  }
  return items.slice(0, 40);
})()`,
  },
  generic_diff: {
    label: 'Any Website — Smart Change & Notification Watcher',
    url: '',
    strategy: 'periodic_check',
    loginUrlPattern: '/login|/signin|accounts\\.google',
    pollIntervalSec: 300,
    extractJs: '',
  },
});

function runtimeDir() {
  if (process.env.XDG_RUNTIME_DIR) return process.env.XDG_RUNTIME_DIR;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  return `/run/user/${uid}`;
}

function browserSocketPath(host = '') {
  const clean = String(host || '').trim();
  const base = runtimeDir();
  if (!clean || clean === 'local') return path.join(base, 'agent-browser', 'control.sock');
  if (!/^[a-zA-Z0-9._-]+$/.test(clean)) throw new Error(`Invalid browser host: ${clean}`);
  return path.join(base, `agent-browser-${clean}`, 'control.sock');
}

function discoverBrowserHosts() {
  const base = runtimeDir();
  const hosts = [];
  let entries = [];
  try { entries = fs.readdirSync(base); } catch { return hosts; }
  for (const name of entries) {
    if (name === 'agent-browser') {
      const sock = path.join(base, name, 'control.sock');
      if (fs.existsSync(sock)) hosts.push({ host: 'local', socketPath: sock });
    } else if (name.startsWith('agent-browser-')) {
      const host = name.slice('agent-browser-'.length);
      const sock = path.join(base, name, 'control.sock');
      if (host && fs.existsSync(sock)) hosts.push({ host, socketPath: sock });
    }
  }
  return hosts;
}

// Talk directly to agent-browser's HTTP-over-Unix-socket controller (same protocol as client.mjs).
function browserRequest(host, op, args = {}, { timeoutMs = DEFAULT_TIMEOUT_MS, owner = OWNER_TAG, socketPathOverride = null } = {}) {
  const sock = socketPathOverride || browserSocketPath(host);
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(sock)) {
      return reject(new Error(`Browser controller "${host || 'local'}" is not available (${sock} missing).`));
    }
    const payload = JSON.stringify({ op, args, owner });
    const req = http.request({
      socketPath: sock,
      path: '/command',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
      timeout: timeoutMs,
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        if (res.statusCode >= 200 && res.statusCode < 300 && json && 'data' in json) {
          return resolve(json.data);
        }
        reject(new Error((json && json.error) || `agent-browser ${op} failed (${res.statusCode}): ${text.slice(0, 200)}`));
      });
    });
    req.on('timeout', () => req.destroy(new Error(`agent-browser ${op} timed out after ${timeoutMs} ms`)));
    req.on('error', err => reject(new Error(`agent-browser "${host || 'local'}" unreachable: ${err.message}`)));
    req.end(payload);
  });
}

// Preload script injected via `Page.addScriptToEvaluateOnNewDocument` into every
// hidden CDP watcher target before the page loads:
//   1. Neutralizes focus/dialog/popup APIs (`focus`, `alert`, `confirm`, `prompt`, `open`).
//   2. Mutes media playback so background pages never chirp or autoplay sound.
//   3. Drives `requestAnimationFrame` via `setTimeout(16)` because hidden targets have
//      no display vsync (without this, virtualized SPAs like Slack hang on spinners).
//   4. Replaces `window.Notification` silently (never invokes native OS notifications;
//      buffers calls for `keep_open` watchers when `captureNotifications` is enabled).
function buildHiddenPreloadScript({ captureNotifications = false } = {}) {
  const perm = captureNotifications ? 'granted' : 'denied';
  return `(() => {
    if (window.__chatteringHiddenWatcher) return;
    window.__chatteringHiddenWatcher = true;
    window.__chatteringSilentNotifs = window.__chatteringSilentNotifs || [];
    try { window.focus = () => {}; } catch {}
    try { window.alert = () => {}; } catch {}
    try { window.confirm = () => false; } catch {}
    try { window.prompt = () => null; } catch {}
    try { window.open = () => null; } catch {}
    try {
      if (typeof HTMLMediaElement === 'function' && HTMLMediaElement.prototype) {
        const origPlay = HTMLMediaElement.prototype.play;
        if (typeof origPlay === 'function' && !origPlay.__chatteringMuted) {
          function mutedPlay() {
            try { this.muted = true; this.volume = 0; } catch {}
            return Promise.resolve();
          }
          mutedPlay.__chatteringMuted = true;
          HTMLMediaElement.prototype.play = mutedPlay;
        }
      }
    } catch {}
    try {
      let nextRafId = 1;
      const rafTimers = new Map();
      window.requestAnimationFrame = (cb) => {
        const id = nextRafId++;
        const t = setTimeout(() => {
          rafTimers.delete(id);
          try { cb(performance.now()); } catch (e) { setTimeout(() => { throw e; }, 0); }
        }, 16);
        rafTimers.set(id, t);
        return id;
      };
      window.cancelAnimationFrame = (id) => {
        const t = rafTimers.get(id);
        if (t !== undefined) { clearTimeout(t); rafTimers.delete(id); }
      };
    } catch {}
    try {
      if (typeof window.Notification === 'function' && !window.Notification.__chatteringSilent) {
        const OrigNotif = window.Notification;
        function SilentNotification(title, opts) {
          this.title = String(title || '');
          this.body = String((opts && opts.body) || '');
          this.tag = (opts && opts.tag) || '';
          this.close = () => {};
          this.addEventListener = () => {};
          this.removeEventListener = () => {};
          this.dispatchEvent = () => false;
          ${captureNotifications ? `try {
            const item = {
              kind: 'notification',
              sender: document.domain || location.hostname,
              title: String(title || document.title || 'Web Notification'),
              body: String((opts && opts.body) || ''),
              dedupeKey: 'notif:' + location.hostname + ':' + String(title || '') + ':' + String((opts && opts.body) || '').slice(0, 120) + ':' + ((opts && opts.tag) || Math.floor(Date.now() / 60000)),
            };
            if (typeof window.__chatteringWatcherPush === 'function') {
              window.__chatteringWatcherPush(item);
            } else {
              window.__chatteringSilentNotifs.push(item);
              if (window.__chatteringSilentNotifs.length > 100) window.__chatteringSilentNotifs.shift();
            }
          } catch {}` : ''}
        }
        SilentNotification.prototype = Object.create(OrigNotif.prototype);
        Object.defineProperty(SilentNotification, 'permission', { get: () => ${JSON.stringify(perm)} });
        SilentNotification.requestPermission = () => Promise.resolve(${JSON.stringify(perm)});
        SilentNotification.__chatteringSilent = true;
        SilentNotification.__chatteringWrapped = true;
        window.Notification = SilentNotification;
      }
    } catch {}
  })();`;
}

// Injected lightweight live probe for `keep_open` targets:
// captures Web Notifications, document.title badge transitions, and meaningful DOM additions
// into `window.__chatteringWatcher` without disturbing the page or stealing focus.
const LIVE_PROBE_SCRIPT = `(() => {
  if (window.__chatteringWatcher && window.__chatteringWatcher.installed) {
    return { installed: true, queued: window.__chatteringWatcher.queue.length };
  }
  const state = { installed: true, queue: [], lastTitle: document.title || '', seen: new Set() };
  const push = (item) => {
    const key = String(item.dedupeKey || (item.kind + ':' + item.title + ':' + (item.body || '').slice(0, 80)));
    if (state.seen.has(key)) return;
    state.seen.add(key);
    if (state.seen.size > 400) {
      const first = state.seen.values().next().value;
      if (first) state.seen.delete(first);
    }
    state.queue.push({ ...item, dedupeKey: key, ts: new Date().toISOString(), url: location.href });
    if (state.queue.length > 100) state.queue.shift();
  };
  window.__chatteringWatcherPush = push;
  if (Array.isArray(window.__chatteringSilentNotifs) && window.__chatteringSilentNotifs.length) {
    for (const early of window.__chatteringSilentNotifs.splice(0)) push(early);
  }

  // 1. Intercept window.Notification calls from the web app (silent inside hidden targets)
  if (typeof window.Notification === 'function' && !window.Notification.__chatteringWrapped) {
    const OrigNotif = window.Notification;
    const isHidden = Boolean(window.__chatteringHiddenWatcher);
    function WrappedNotification(title, opts) {
      try {
        push({
          kind: 'notification',
          sender: document.domain || location.hostname,
          title: String(title || document.title || 'Web Notification'),
          body: String((opts && opts.body) || ''),
          dedupeKey: 'notif:' + location.hostname + ':' + String(title || '') + ':' + String((opts && opts.body) || '').slice(0, 120) + ':' + (opts && opts.tag || Math.floor(Date.now() / 60000)),
        });
      } catch {}
      if (isHidden) {
        this.title = String(title || '');
        this.body = String((opts && opts.body) || '');
        this.close = () => {};
        return;
      }
      return new OrigNotif(title, opts);
    }
    WrappedNotification.prototype = isHidden ? Object.create(OrigNotif.prototype) : OrigNotif.prototype;
    Object.defineProperty(WrappedNotification, 'permission', { get: () => (isHidden ? 'granted' : OrigNotif.permission) });
    WrappedNotification.requestPermission = (...a) => (isHidden ? Promise.resolve('granted') : OrigNotif.requestPermission(...a));
    WrappedNotification.__chatteringWrapped = true;
    try { window.Notification = WrappedNotification; } catch {}
  }

  // 2. Watch document.title unread badge changes like "(3) Prolific" or "• Slack"
  const titleEl = document.querySelector('title');
  const checkTitle = () => {
    const t = document.title || '';
    if (t && t !== state.lastTitle) {
      const prev = state.lastTitle;
      state.lastTitle = t;
      const badgeNow = /^\\s*\\((\\d+)\\)|^\\s*[•●*]\\s/.exec(t);
      const badgePrev = /^\\s*\\((\\d+)\\)|^\\s*[•●*]\\s/.exec(prev);
      const nNow = badgeNow && badgeNow[1] ? Number(badgeNow[1]) : (badgeNow ? 1 : 0);
      const nPrev = badgePrev && badgePrev[1] ? Number(badgePrev[1]) : (badgePrev ? 1 : 0);
      if (nNow > nPrev) {
        push({
          kind: 'title_badge',
          sender: location.hostname,
          title: t,
          body: 'Page title changed from "' + prev + '" to "' + t + '"',
          dedupeKey: 'badge:' + location.hostname + ':' + t + ':' + Math.floor(Date.now() / 60000),
        });
      }
    }
  };
  if (titleEl) {
    new MutationObserver(checkTitle).observe(titleEl, { childList: true, characterData: true, subtree: true });
  }
  setInterval(checkTitle, 5000);

  window.__chatteringWatcher = state;
  return { installed: true, queued: state.queue.length };
})()`;

const DRAIN_PROBE_SCRIPT = `(() => {
  const s = window.__chatteringWatcher;
  if (!s || !Array.isArray(s.queue)) return [];
  const items = s.queue.splice(0, s.queue.length);
  return items;
})()`;

// Generic zero-code extractor when user hasn't written a custom `extractJs`.
const GENERIC_SNAPSHOT_SCRIPT = `(() => {
  const title = document.title || location.hostname;
  const url = location.href;
  const clone = document.body ? document.body.cloneNode(true) : null;
  if (clone) {
    for (const bad of clone.querySelectorAll('script,style,noscript,svg,iframe')) bad.remove();
  }
  const rawText = clone ? (clone.innerText || '') : '';
  const lines = rawText.split(/\\n+/).map(l => l.replace(/\\s+/g, ' ').trim()).filter(l => l.length >= 4 && l.length <= 500);
  const deduped = [];
  const seen = new Set();
  for (const l of lines) {
    if (seen.has(l)) continue;
    seen.add(l);
    deduped.push(l);
    if (deduped.length >= 250) break;
  }
  return { title, url, text: deduped.join('\\n'), lineCount: deduped.length };
})()`;

// Compute clean added lines between previous and current text snapshot.
function diffSnapshotLines(prevText, nextText) {
  const prevSet = new Set(String(prevText || '').split('\n').map(l => l.trim()).filter(Boolean));
  const nextLines = String(nextText || '').split('\n').map(l => l.trim()).filter(Boolean);
  const added = [];
  for (const line of nextLines) {
    if (!prevSet.has(line)) added.push(line);
  }
  return added;
}

function matchesLoginWall(url, pageTitle, pattern) {
  const raw = String(pattern || '').trim();
  if (!raw) return false;
  try {
    const re = new RegExp(raw, 'i');
    return re.test(String(url || '')) || re.test(String(pageTitle || ''));
  } catch {
    return String(url || '').toLowerCase().includes(raw.toLowerCase());
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const DEFAULT_VIEWPORT_WIDTH = 1440;
const DEFAULT_VIEWPORT_HEIGHT = 960;

// Track in-flight periodic hidden targets per `${host}:${connectorId}` so any
// interrupted poll's orphan hidden target is closed before creating a new one.
const orphanHiddenTargets = new Map();

function cdpBrowser(host, method, params = {}, { sessionId = undefined, requestFn = browserRequest, timeoutMs = 15000 } = {}) {
  const args = { scope: 'browser', method, params: params || {}, timeout: timeoutMs };
  if (sessionId) args.sessionId = sessionId;
  return requestFn(host, 'cdp', args);
}

async function cdpEval(host, sessionId, expression, { requestFn = browserRequest, timeoutMs = 15000 } = {}) {
  const res = await cdpBrowser(host, 'Runtime.evaluate', {
    expression: String(expression),
    returnByValue: true,
    awaitPromise: true,
    userGesture: false,
    timeout: timeoutMs,
  }, { sessionId, requestFn, timeoutMs: timeoutMs + 5000 });
  if (res && res.exceptionDetails) {
    const desc = (res.exceptionDetails.exception && res.exceptionDetails.exception.description)
      || res.exceptionDetails.text
      || 'Evaluation failed';
    throw new Error(String(desc));
  }
  const r = res && res.result;
  if (!r) return undefined;
  if ('value' in r) return r.value;
  if (r.unserializableValue !== undefined) return r.unserializableValue;
  return undefined;
}

async function findLiveHiddenTarget(host, targetId, { requestFn = browserRequest } = {}) {
  if (!targetId) return null;
  try {
    const res = await cdpBrowser(host, 'Target.getTargets', {
      filter: [{ type: 'other', exclude: false }],
    }, { requestFn });
    const infos = Array.isArray(res && res.targetInfos) ? res.targetInfos : [];
    return infos.find(t => t && t.targetId === targetId) || null;
  } catch {
    return null;
  }
}

function makeVisibleSession(host, tabId, opened, requestFn) {
  return {
    mode: 'visible',
    tabId,
    opened,
    async eval(expression) {
      const raw = await requestFn(host, 'eval', { tab: tabId, expression });
      return (raw && typeof raw === 'object' && 'value' in raw) ? raw.value : raw;
    },
    async navigate(url) {
      await requestFn(host, 'navigate', { tab: tabId, url });
    },
    async cleanup({ close = false } = {}) {
      // NEVER close a user's pre-existing visible tab!
      if (close && opened && tabId) {
        await requestFn(host, 'close', { tab: tabId }).catch(() => {});
      }
    },
  };
}

function makeHiddenSession(host, targetId, sessionId, opened, orphanKey, requestFn) {
  return {
    mode: 'hidden',
    tabId: targetId,
    opened,
    async eval(expression, timeoutMs = 15000) {
      return cdpEval(host, sessionId, expression, { requestFn, timeoutMs });
    },
    async navigate(url) {
      const nav = await cdpBrowser(host, 'Page.navigate', { url }, { sessionId, requestFn });
      if (nav && nav.errorText) throw new Error(nav.errorText);
    },
    async cleanup({ close = false } = {}) {
      if (sessionId) {
        await cdpBrowser(host, 'Target.detachFromTarget', { sessionId }, { requestFn }).catch(() => {});
      }
      if (close && targetId) {
        try {
          await cdpBrowser(host, 'Target.closeTarget', { targetId }, { requestFn });
          if (orphanKey && orphanHiddenTargets.get(orphanKey) === targetId) {
            orphanHiddenTargets.delete(orphanKey);
          }
        } catch {
          // Only record as an orphan if closing failed — never mark an active in-flight target!
          if (orphanKey) orphanHiddenTargets.set(orphanKey, targetId);
        }
      }
    },
  };
}

// Acquire an invisible hidden CDP watcher session (zero browser windows, zero
// visible tabs, zero focus stealing). Only touches a visible tab if the user
// explicitly opted into `reuseExistingTab: true` or `allowVisibleTab: true`.
async function ensureWatcherSession(host, url, {
  connectorId = '',
  strategy = 'periodic_check',
  existingTabId = null,
  existingHidden = true,
  reuseExistingTab = false,
  allowVisibleTab = false,
  viewportWidth = DEFAULT_VIEWPORT_WIDTH,
  viewportHeight = DEFAULT_VIEWPORT_HEIGHT,
  requestFn = browserRequest,
} = {}) {
  const tabKey = t => (t && (t.tab || t.id || t.tabId)) || null;

  // 1. Optional reuse of an already-open visible tab ONLY when explicitly requested.
  if (reuseExistingTab) {
    const tabs = await requestFn(host, 'tabs', {}).catch(() => []);
    const list = Array.isArray(tabs) ? tabs : (tabs && Array.isArray(tabs.tabs) ? tabs.tabs : []);
    if (existingTabId && !existingHidden) {
      const hit = list.find(t => tabKey(t) === existingTabId);
      if (hit) return makeVisibleSession(host, tabKey(hit), false, requestFn);
    }
    let targetOrigin = '';
    let targetPath = '';
    try {
      const u = new URL(url);
      targetOrigin = u.origin;
      targetPath = u.pathname;
    } catch {}
    if (targetOrigin) {
      const exact = list.find(t => t && typeof t.url === 'string' && t.url.startsWith(targetOrigin + targetPath));
      if (exact && tabKey(exact)) return makeVisibleSession(host, tabKey(exact), false, requestFn);
    }
  }

  const orphanKey = connectorId ? `${host || 'local'}:${connectorId}` : '';

  // 2. Reuse a live `keep_open` hidden target if still alive.
  if (strategy === 'keep_open' && existingTabId && existingHidden !== false) {
    const live = await findLiveHiddenTarget(host, existingTabId, { requestFn });
    if (live) {
      const attached = await cdpBrowser(host, 'Target.attachToTarget', {
        targetId: existingTabId,
        flatten: true,
      }, { requestFn });
      if (attached && attached.sessionId) {
        return makeHiddenSession(host, existingTabId, attached.sessionId, false, orphanKey, requestFn);
      }
    }
  }

  // 3. Clean up any orphaned periodic hidden target from a previously interrupted poll.
  if (strategy === 'periodic_check' && orphanKey) {
    const staleId = orphanHiddenTargets.get(orphanKey);
    if (staleId) {
      orphanHiddenTargets.delete(orphanKey);
      await cdpBrowser(host, 'Target.closeTarget', { targetId: staleId }, { requestFn }).catch(() => {});
    }
  }

  // 4. Create a truly invisible hidden target (`hidden: true` — no window, no tab strip).
  let created = null;
  try {
    created = await cdpBrowser(host, 'Target.createTarget', {
      url: 'about:blank',
      hidden: true,
    }, { requestFn });
  } catch (err) {
    if (!allowVisibleTab) {
      throw new Error(
        `Browser host "${host || 'local'}" does not support invisible hidden targets (${err.message}). `
        + 'Refusing to open a visible tab that would interrupt your desktop; upgrade Chromium/agent-browser or set allowVisibleTab: true explicitly.'
      );
    }
    // Explicit opt-in legacy visible-tab fallback (never used by default)
    const opened = await requestFn(host, 'open', { url });
    const tabId = tabKey(opened);
    if (!tabId) throw new Error('agent-browser open returned no tab id');
    return makeVisibleSession(host, tabId, true, requestFn);
  }

  const targetId = created && created.targetId;
  if (!targetId) throw new Error('CDP Target.createTarget(hidden: true) returned no targetId');

  let sessionId = null;
  try {
    const attached = await cdpBrowser(host, 'Target.attachToTarget', {
      targetId,
      flatten: true,
    }, { requestFn });
    sessionId = attached && attached.sessionId;
    if (!sessionId) throw new Error('CDP Target.attachToTarget returned no sessionId');

    // Note: enable Page (needed for addScriptToEvaluateOnNewDocument) but NOT Runtime,
    // so noisy SPA console logs never flood agent-browser's event ring buffer.
    await cdpBrowser(host, 'Page.enable', {}, { sessionId, requestFn });
    const w = Math.max(800, Math.min(2560, Number(viewportWidth) || DEFAULT_VIEWPORT_WIDTH));
    const h = Math.max(600, Math.min(1800, Number(viewportHeight) || DEFAULT_VIEWPORT_HEIGHT));
    await cdpBrowser(host, 'Emulation.setDeviceMetricsOverride', {
      width: w,
      height: h,
      screenWidth: w,
      screenHeight: h,
      deviceScaleFactor: 1,
      mobile: false,
    }, { sessionId, requestFn });
    await cdpBrowser(host, 'Page.addScriptToEvaluateOnNewDocument', {
      source: buildHiddenPreloadScript({ captureNotifications: strategy === 'keep_open' }),
    }, { sessionId, requestFn });
    const nav = await cdpBrowser(host, 'Page.navigate', { url }, { sessionId, requestFn });
    if (nav && nav.errorText) throw new Error(nav.errorText);

    return makeHiddenSession(host, targetId, sessionId, true, orphanKey, requestFn);
  } catch (err) {
    if (sessionId) {
      await cdpBrowser(host, 'Target.detachFromTarget', { sessionId }, { requestFn }).catch(() => {});
    }
    try {
      await cdpBrowser(host, 'Target.closeTarget', { targetId }, { requestFn });
    } catch {
      if (strategy === 'periodic_check' && orphanKey) orphanHiddenTargets.set(orphanKey, targetId);
    }
    throw err;
  }
}

// Run one poll cycle of a Web Watcher connector.
async function pollWebWatcher(connector, { cursor = {}, prevSnapshot = '', requestFn = browserRequest } = {}) {
  const cfg = (connector && connector.config) || {};
  const url = String(cfg.url || '').trim();
  if (!url || !/^https?:\/\//i.test(url)) {
    throw new Error('Web Watcher requires an http(s) URL');
  }
  const host = String(cfg.browserHost || 'spark').trim();
  const strategy = cfg.strategy === 'keep_open' ? 'keep_open' : 'periodic_check';
  const settleMs = Math.max(200, Math.min(15000, Number(cfg.settleMs) || 1800));
  const loginPattern = cfg.loginUrlPattern || '/login|/signin|accounts\\.google\\.com/v3/signin';
  const extractJs = String(cfg.extractJs || '').trim();
  const closeAfter = strategy === 'periodic_check' && cfg.closeTabAfter !== false;

  const session = await ensureWatcherSession(host, url, {
    connectorId: connector.id || '',
    strategy,
    existingTabId: cursor.tabId || null,
    existingHidden: cursor.hidden !== false,
    reuseExistingTab: cfg.reuseExistingTab === true,
    allowVisibleTab: cfg.allowVisibleTab === true,
    viewportWidth: cfg.viewportWidth,
    viewportHeight: cfg.viewportHeight,
    requestFn,
  });

  const willClose = closeAfter && (session.mode === 'hidden' || session.opened);

  try {
    // For periodic_check on an already-open target, navigate gently if requested
    if (strategy === 'periodic_check' && !session.opened && cfg.reloadOnPoll !== false) {
      await session.navigate(url);
      await sleep(settleMs);
    } else if (session.opened) {
      await sleep(settleMs);
    }

    // Wait for an optional CSS selector to appear (up to ~12s for heavy SPAs like Slack)
    if (cfg.waitSelector) {
      const sel = JSON.stringify(String(cfg.waitSelector));
      const maxChecks = Math.max(6, Math.min(30, Number(cfg.waitSelectorChecks) || 24));
      for (let i = 0; i < maxChecks; i++) {
        const ready = await session.eval(`Boolean(document.querySelector(${sel}))`).catch(() => false);
        if (ready === true) break;
        await sleep(500);
      }
    }

    // Check current URL & title for login-wall redirection
    const meta = (await session.eval('({ url: location.href, title: document.title || "", host: location.hostname })')) || {};
    if (matchesLoginWall(meta.url, meta.title, loginPattern)) {
      return {
        signals: [],
        nextCursor: {
          ...cursor,
          tabId: willClose ? null : session.tabId,
          hidden: willClose ? false : (session.mode === 'hidden'),
          watcherMode: session.mode,
          status: 'needs_signin',
          lastUrl: meta.url,
          lastPolledAt: new Date().toISOString(),
        },
        needsSignIn: true,
        signinUrl: meta.url || url,
        nextSnapshot: prevSnapshot,
      };
    }

    const signals = [];
    let nextSnapshot = prevSnapshot;
    const domain = meta.host || (() => { try { return new URL(url).hostname; } catch { return 'web'; } })();

    // Strategy: keep_open installs + drains the live Notification/Title/DOM probe
    if (strategy === 'keep_open') {
      await session.eval(LIVE_PROBE_SCRIPT).catch(() => {});
      const drainedRaw = await session.eval(DRAIN_PROBE_SCRIPT).catch(() => []);
      const drained = Array.isArray(drainedRaw) ? drainedRaw : [];
      for (const ev of drained) {
        if (!ev || typeof ev !== 'object') continue;
        signals.push({
          source: 'web',
          connectorId: connector.id,
          account: connector.account || domain,
          ts: ev.ts || new Date().toISOString(),
          sender: ev.sender || domain,
          channel: ev.channel || connector.name || domain,
          threadId: ev.threadId || `web:${connector.id}:${ev.kind || 'live'}`,
          title: ev.title || `${connector.name} update`,
          body: ev.body || '',
          url: ev.url || meta.url || url,
          trust: connector.defaultTrust || 'external',
          dedupeKey: ev.dedupeKey || undefined,
          projects: connector.defaultProject ? [connector.defaultProject] : [],
          raw: { watcherStrategy: 'keep_open', watcherMode: session.mode, probeKind: ev.kind || 'live', browserHost: host },
        });
      }
    }

    // Custom deterministic JS extractor (0 LLM tokens!)
    if (extractJs) {
      const extractedRaw = await session.eval(extractJs);
      const extracted = Array.isArray(extractedRaw) ? extractedRaw : [];
      for (const item of extracted) {
        if (!item || typeof item !== 'object') continue;
        const title = String(item.title || '').trim();
        const body = String(item.body || '').trim();
        if (!title && !body) continue;
        signals.push({
          source: item.source || 'web',
          connectorId: connector.id,
          account: connector.account || domain,
          ts: item.ts || new Date().toISOString(),
          sender: item.sender || domain,
          senderId: item.senderId || '',
          channel: item.channel || connector.name || domain,
          threadId: item.threadId || `web:${connector.id}`,
          title: title || body.slice(0, 100),
          body,
          url: item.url || meta.url || url,
          trust: connector.defaultTrust || 'external',
          dedupeKey: item.dedupeKey || undefined,
          projects: connector.defaultProject ? [connector.defaultProject] : [],
          raw: { ...(item.raw || {}), watcherStrategy: strategy, watcherMode: session.mode, browserHost: host },
        });
      }
    } else {
      // Zero-code smart text-diff fallback
      const snap = (await session.eval(GENERIC_SNAPSHOT_SCRIPT)) || {};
      const curText = String(snap.text || '');
      nextSnapshot = curText;
      if (prevSnapshot && curText && prevSnapshot !== curText) {
        const added = diffSnapshotLines(prevSnapshot, curText);
        if (added.length > 0) {
          const digest = added.slice(0, 30).join('\n');
          const hash = crypto.createHash('sha256').update(digest).digest('hex').slice(0, 16);
          signals.push({
            source: 'web',
            connectorId: connector.id,
            account: connector.account || domain,
            ts: new Date().toISOString(),
            sender: domain,
            channel: connector.name || domain,
            threadId: `web:${connector.id}:diff`,
            title: `${snap.title || connector.name}: ${added.length} new line${added.length === 1 ? '' : 's'}`,
            body: digest,
            url: snap.url || meta.url || url,
            trust: connector.defaultTrust || 'external',
            dedupeKey: `webdiff:${connector.id}:${hash}`,
            projects: connector.defaultProject ? [connector.defaultProject] : [],
            raw: { watcherStrategy: strategy, watcherMode: session.mode, addedCount: added.length, browserHost: host },
          });
        }
      }
    }

    return {
      signals,
      nextCursor: {
        ...cursor,
        tabId: willClose ? null : session.tabId,
        hidden: willClose ? false : (session.mode === 'hidden'),
        watcherMode: session.mode,
        status: 'ok',
        lastUrl: meta.url || url,
        lastTitle: meta.title || '',
        lastCount: signals.length,
        lastPolledAt: new Date().toISOString(),
      },
      needsSignIn: false,
      nextSnapshot,
    };
  } finally {
    await session.cleanup({ close: willClose });
  }
}

// Inspect a live web page's structure (URL, title, sample DOM items) to help draft an extractJs recipe.
async function inspectWebPage({ browserHost = 'spark', url, requestFn = browserRequest } = {}) {
  const session = await ensureWatcherSession(browserHost, url, {
    strategy: 'periodic_check',
    reuseExistingTab: false,
    allowVisibleTab: false,
    requestFn,
  });
  try {
    if (session.opened) await sleep(2000);
    return await session.eval(`(() => {
      const samples = [];
      const sel = '[role="listitem"], [role="row"], article, li, tr, [data-testid], [data-qa]';
      for (const el of [...document.querySelectorAll(sel)].slice(0, 60)) {
        const text = (el.innerText || '').replace(/\\s+/g, ' ').trim();
        if (text.length < 10 || text.length > 400) continue;
        samples.push({
          tag: el.tagName.toLowerCase(),
          cls: String(el.className || '').slice(0, 80),
          qa: el.getAttribute('data-qa') || el.getAttribute('data-testid') || el.getAttribute('role') || '',
          text: text.slice(0, 220),
        });
        if (samples.length >= 25) break;
      }
      return { url: location.href, title: document.title || '', samples };
    })()`);
  } finally {
    await session.cleanup({ close: session.mode === 'hidden' || session.opened });
  }
}

module.exports = {
  WEB_PRESETS,
  browserSocketPath,
  discoverBrowserHosts,
  browserRequest,
  buildHiddenPreloadScript,
  diffSnapshotLines,
  matchesLoginWall,
  pollWebWatcher,
  inspectWebPage,
  LIVE_PROBE_SCRIPT,
  DRAIN_PROBE_SCRIPT,
  GENERIC_SNAPSHOT_SCRIPT,
};
