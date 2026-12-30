// background.js — the extension's menus (right click on a page or a link),
// and the answer to a save made without the popup: the button's badge.
import * as C from './chattering.js';

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'save-page', title: 'Save this page to your reading list', contexts: ['page', 'selection'] });
    chrome.contextMenus.create({ id: 'save-link', title: 'Save this link to your reading list', contexts: ['link'] });
  });
  chrome.alarms.create('chattering-web-watchers', { periodInMinutes: 2 });
});

chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name !== 'chattering-web-watchers') return;
  try {
    const watchers = await C.fetchExtensionWatchers();
    if (!watchers.length) return;
    const tabs = await chrome.tabs.query({});
    const { watcherSnaps = {} } = await chrome.storage.local.get('watcherSnaps');
    let changedSnaps = false;
    const collected = [];

    for (const w of watchers) {
      const url = w && w.config && w.config.url;
      if (!url) continue;
      let origin = '';
      try { origin = new URL(url).origin; } catch { continue; }
      const tab = tabs.find(t => t && typeof t.url === 'string' && t.url.startsWith(origin));
      if (!tab || !tab.id) continue;
      const [{ result } = {}] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          const clone = document.body ? document.body.cloneNode(true) : null;
          if (clone) for (const bad of clone.querySelectorAll('script,style,noscript,svg,iframe')) bad.remove();
          const lines = (clone ? clone.innerText : '').split(/\n+/).map(l => l.replace(/\s+/g, ' ').trim()).filter(l => l.length >= 4 && l.length <= 400);
          return { title: document.title || location.hostname, url: location.href, host: location.hostname, lines: [...new Set(lines)].slice(0, 200) };
        },
      }).catch(() => []);
      if (!result || !Array.isArray(result.lines)) continue;
      const prev = new Set(Array.isArray(watcherSnaps[w.id]) ? watcherSnaps[w.id] : []);
      if (prev.size > 0) {
        const added = result.lines.filter(l => !prev.has(l));
        if (added.length) {
          collected.push({
            source: w.kind === 'slack' ? 'slack' : 'web',
            connectorId: w.id,
            account: w.account || result.host,
            sender: result.host,
            channel: w.name || result.host,
            threadId: `web:${w.id}:diff`,
            title: `${result.title}: ${added.length} new line${added.length === 1 ? '' : 's'}`,
            body: added.slice(0, 30).join('\n'),
            url: result.url,
            trust: w.defaultTrust || 'external',
            projects: w.defaultProject ? [w.defaultProject] : [],
          });
        }
      }
      watcherSnaps[w.id] = result.lines;
      changedSnaps = true;
    }
    if (changedSnaps) await chrome.storage.local.set({ watcherSnaps });
    if (collected.length) await C.ingestWatchedSignals(collected);
  } catch {}
});

async function badge(text, color, title) {
  try {
    await chrome.action.setBadgeBackgroundColor({ color });
    await chrome.action.setBadgeText({ text });
    if (title) await chrome.action.setTitle({ title });
    setTimeout(() => { chrome.action.setBadgeText({ text: '' }); chrome.action.setTitle({ title: 'Save to your Chattering reading list (Alt+Shift+S)' }); }, 6000);
  } catch {}
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  try {
    await badge('…', '#6b736d');
    const out = info.menuItemId === 'save-link' ? await C.saveLink(info.linkUrl, info.selectionText || '') : await C.save(tab);
    const it = out.item;
    const where = out.again ? 'already on your list' : it.projects && it.projects.length ? 'saved under ' + it.projects.join(', ') : 'saved to your inbox';
    await badge('✓', '#2f8a4a', `${it.title}: ${where}. Click to file it or open it.`);
  } catch (e) {
    await badge('!', '#b3261e', 'Not saved: ' + e.message + (e.unlinked ? ' Click the button to link this browser.' : ''));
  }
});

// The PDF downloaded right after a save that lacked it (chattering.js
// attachDownload): attached to that item, and the button says so.
chrome.downloads.onChanged.addListener(async delta => {
  if (!delta.state || delta.state.current !== 'complete') return;
  try {
    const [download] = await chrome.downloads.search({ id: delta.id });
    const title = await C.attachDownload(download);
    if (title) await badge('✓', '#2f8a4a', `The PDF you downloaded is attached to “${title}”.`);
  } catch (e) {
    await badge('!', '#b3261e', 'The downloaded PDF was not attached: ' + e.message);
  }
});
