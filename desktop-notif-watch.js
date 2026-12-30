'use strict';
// desktop-notif-watch.js — Opt-in Linux D-Bus desktop notification collector (design/118).
//
// Runs inside `hotkeys-device.js` on DGX Spark, lambda, or XPSwhite.
// Watches `org.freedesktop.Notifications` (`member='Notify'`) over the session D-Bus
// via `dbus-monitor`, capturing Chromium web notifications (Slack, Prolific, Shopify,
// Gmail, X) and native desktop alerts with ZERO extra browser tabs and ZERO focus steal.
//
// Always skips Chattering's own notifications to prevent feedback loops.

const { spawn } = require('node:child_process');
const os = require('node:os');

// Parse a single `dbus-monitor` Notify method_call block into { app, title, body }.
function parseDbusNotifyBlock(block) {
  const strings = [];
  const re = /^\s*string\s+"((?:\\.|[^"\\])*)"$/gm;
  let m;
  while ((m = re.exec(block)) !== null) {
    strings.push(m[1].replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\'));
  }
  // org.freedesktop.Notifications.Notify(app_name, replaces_id, app_icon, summary, body, actions, hints, expire_timeout)
  // First 4 strings in order are: app_name, app_icon, summary (title), body.
  if (strings.length < 3) return null;
  const app = strings[0] || 'Desktop';
  const title = strings[2] || '';
  const body = strings[3] || '';
  if (!title && !body) return null;
  return { app, title, body };
}

function shouldCaptureDesktopNotif(item, filter = {}) {
  if (!item) return false;
  const appLower = String(item.app || '').toLowerCase();
  const titleLower = String(item.title || '').toLowerCase();
  // Hard self-loop guard: never ingest Chattering's own desktop notifications
  if (appLower.includes('chattering') || titleLower.startsWith('chattering')) return false;
  const mode = filter.mode === 'allowlist' ? 'allowlist' : 'blocklist';
  const apps = Array.isArray(filter.apps) ? filter.apps.map(a => String(a).toLowerCase().trim()).filter(Boolean) : [];
  if (mode === 'allowlist') {
    return apps.some(a => appLower.includes(a));
  }
  return !apps.some(a => appLower.includes(a));
}

function startDesktopNotifWatch({ onSignal, getFilter = () => ({ enabled: false }), log = () => {} } = {}) {
  if (process.platform !== 'linux') return { stop() {} };
  let child = null;
  let stopped = false;
  let retryTimer = null;
  const host = os.hostname();

  function launch() {
    if (stopped) return;
    const filter = getFilter() || {};
    if (!filter.enabled) {
      retryTimer = setTimeout(launch, 15000);
      if (retryTimer.unref) retryTimer.unref();
      return;
    }
    try {
      child = spawn('dbus-monitor', [
        '--session',
        "interface='org.freedesktop.Notifications',member='Notify'",
      ], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (e) {
      log('dbus-monitor spawn failed: ' + e.message);
      return;
    }

    let buf = '';
    let curBlock = '';
    const flush = () => {
      if (!curBlock) return;
      const parsed = parseDbusNotifyBlock(curBlock);
      curBlock = '';
      if (!parsed) return;
      const curFilter = getFilter() || {};
      if (!curFilter.enabled || !shouldCaptureDesktopNotif(parsed, curFilter)) return;
      const ts = new Date().toISOString();
      onSignal({
        source: 'desktop',
        connectorId: `desktop:${host}`,
        account: host,
        ts,
        sender: parsed.app,
        channel: `${host} · ${parsed.app}`,
        threadId: `desktop:${host}:${parsed.app}:${parsed.title.slice(0, 60)}`,
        title: parsed.title || parsed.app,
        body: parsed.body || '',
        trust: 'external',
        dedupeKey: `desktop:${host}:${parsed.app}:${parsed.title}:${parsed.body.slice(0, 120)}:${ts.slice(0, 16)}`,
        raw: { host, app: parsed.app },
      });
    };

    child.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (line.startsWith('method call ') && line.includes('member=Notify')) {
          flush();
          curBlock = line + '\n';
        } else if (curBlock) {
          if (/^(method return|signal |error |method call )/.test(line)) {
            flush();
          } else {
            curBlock += line + '\n';
          }
        }
      }
    });

    child.on('exit', () => {
      flush();
      child = null;
      if (!stopped) {
        retryTimer = setTimeout(launch, 10000);
        if (retryTimer.unref) retryTimer.unref();
      }
    });
    child.on('error', () => { child = null; });
  }

  launch();
  return {
    stop() {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (child) { try { child.kill('SIGTERM'); } catch {} child = null; }
    },
    refresh() {
      const f = getFilter() || {};
      if (f.enabled && !child && !stopped) {
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        launch();
      } else if (!f.enabled && child) {
        try { child.kill('SIGTERM'); } catch {}
        child = null;
      }
    },
  };
}

module.exports = {
  parseDbusNotifyBlock,
  shouldCaptureDesktopNotif,
  startDesktopNotifWatch,
};
