# Chattering for Chromium browsers

One click (or **Alt+Shift+S**) saves the page you are on to your Chattering
reading list (design/111): a paper's PDF as your browser sees it (your library
sign-ins work), an article without its clutter. Right click a page or a link
for the same. The Reading page of Chattering, on any device, is where you
read and mark what you saved.

## Install

1. In Chattering: Reading → *Save from your browser* → *Download the
   extension*, and unzip it (or use this folder of a Chattering checkout).
2. In Chrome, Chromium, Edge or Brave: `chrome://extensions` → turn on
   *Developer mode* → *Load unpacked* → choose the unzipped folder.
3. Pin the Chattering button, click it, give it your Chattering's address
   (as you open it in this browser) and approve the code it shows on the
   Reading page.

## What it may do, and why

- **activeTab + scripting**: read the page you are on, only when you click
  the button, press its key or use its menu. Nothing runs on any page
  otherwise.
- **Your Chattering's address** (asked when you link it): to send what you
  save there.
- **All sites, only if you allow it** (Chrome asks; the extension works
  without it): to fetch a paper's PDF when it sits on another site than its
  page. Without it, Chattering fetches the open copy itself when there is one.

- **Files on this computer, only if you turn it on**: a PDF opened from a
  folder (`file:///…/paper.pdf`) is saved once you turn on *Allow access to
  file URLs* in the extension's settings (`chrome://extensions`, Details).
  The button says so and opens the setting the first time. Chattering reads
  a file only when you save it.

- **Downloads**: some publishers (ACM, behind Cloudflare) give a PDF only
  to the browser's own page loads; nothing else may fetch it again. After
  you save such a PDF tab, the extension asks you to press the viewer's
  download button, and attaches the next PDF downloaded (within ten
  minutes) to what you saved. It reads no other download.

It keeps one secret, the link to your Chattering. That link opens only the
routes that save to your reading list, for you; it cannot read your
conversations or files. Unlink it from the extension or from Chattering's
Reading page.

## Files

- `manifest.json` — Manifest V3; Chrome 116 or newer.
- `chattering.js` — linking, reading the page, saving.
- `popup.*` — the button: saves at once, then shows where it was filed.
- `background.js` — the right-click menus.
- `vendor/Readability.js` — Mozilla's Readability 0.6.0 (Apache-2.0), the
  same file as Chattering's `vendor/readability/0.6.0/`.
