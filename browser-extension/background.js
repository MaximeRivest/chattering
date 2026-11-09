// background.js — the extension's menus (right click on a page or a link),
// and the answer to a save made without the popup: the button's badge.
import * as C from './chattering.js';

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'save-page', title: 'Save this page to your reading list', contexts: ['page', 'selection'] });
    chrome.contextMenus.create({ id: 'save-link', title: 'Save this link to your reading list', contexts: ['link'] });
  });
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
