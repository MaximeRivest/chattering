# 111 — Reading: save in one action, read and mark anywhere

*2026-11-09. Asked and built the same day. Maxime: "while I am at the
computer, I often find papers or blogs I would like to read and annotate as
related to some projects in chattering, and from my e-ink or phone, how can
we make that super easy for me to do? essentially a sort of one click / one
action way from the computer and a clear place from the devices to find them
all and read / annotate comfortably?" Then: "yes, go make a chattering
extension (I can imagine many use cases for it!), yes one library per person!
yes go for Lilly too! do it all."*

## The job

*When I find something worth reading at the computer, let me keep it in one
action, without deciding anything; later, on whatever device I am on (the
e-ink tablet on the couch, the phone), let me find it in one clear place,
read it comfortably and mark it; and let my marks count for the project it
belongs to, for me and for the agents working there.*

What people use for this today: Zotero (papers, with the browser
connector: one click keeps the PDF as the browser sees it, institutional
sign-ins included), Pocket or Readwise Reader (articles without the clutter,
highlights), a reMarkable or a Boox (reading and pen marks on paper-like
screens). The lesson of all of them: **capture takes zero decisions; sorting
happens later, and a good guess makes "later" rare.**

## What it is

| Piece | Where |
|---|---|
| A library per person, a plain folder an agent reads: one folder per item (`item.json`, `paper.pdf`, `paper.marked.pdf`, `article.html`, `article.md`, `images/`, `marks.json`, `notes.md`, `notes/`) | `reading.js` (what a page is), `reading-store.js` (the files) |
| Kept as its person: the owner's in `~/notes/chattering/reading/`, someone on their own account (Lilly) in *their* home, written by *their* host process (`person-ops.js` `reading`); others of the household on the service account in `reading/.people/<id>/` | `server.js` `readingLibraryOf` |
| The routes: `/api/reading` (the list), `/item`, `/file` (a part, ranges, sandboxed), `/save`, `/upload`, `/update`, `/mark`, `/remove`, `/restore`, `/fetch` + `/article` (a bare link's page, extracted in the browser), `/retry`, `/note`, `/link` + `/unlink` (browsers), `/extension.zip` | `server.js` `readingRoute`; `policy.js` (member; `theirs` on an own account) |
| After a save, behind it: the paper's details by DOI (the Scholars database, as citation cards do), an open PDF when only a page was saved, a bare link's page and article, an article's pictures | `server.js` `readingEnrich` |
| Which project: the project's own name in the item counts most, then words it shares with what the project is about (its overview and intent documents, tf-idf across projects), then a little recency. Filed only when the first is clearly ahead; else the inbox, with the guesses as one-tap suggestions | `reading.js` `guessProjects` |
| The browser extension (Chromium, Manifest V3): the button (or **Alt+Shift+S**) saves the page at once, then shows where it was filed and lets you change it; right-click menus for a page or a link | `browser-extension/` |
| The Reading page: To read / Done / All, by project, a box for a link, PDFs dropped; one item full page or beside a conversation | `reading-ui.js`, `reading.css` |
| A paper: the PDF reader with its own highlighter, text, pen and image tools; marks kept as real PDF annotations in `paper.marked.pdf` (any PDF reader shows them), the original untouched; what the marks say listed in `notes.md` | `pdf-viewer-config.js` `keepMarks`, `summarize` |
| An article: Readability's text in reading type, cleaned again with DOMPurify, no scripts; select words → Highlight / Note / Ask; tap a highlight for its note, colour, removal | `reading-ui.js` |
| Where the reader is (a PDF's page, an article's share), kept on the server: every device opens it there | `place` in `item.json` |
| ✎ a note about it (pen or keyboard, design/103), in the item's `notes/`, beside the paper | `/api/reading/note`, `ink-notes.js` `isReadingNotesDir` |
| Ask an agent: a new conversation in the item's project, its first message prepared (what it is, its folder, the marks in question) | `askAgent` |
| Android: Share → Chattering (*Save to Reading*) from any app, a link or a PDF | `ShareIngest.kt`, `MainActivity.kt`, the manifest; `reading-ui.js` `takeShared` |
| Agents: `chattering reading [PROJECT]`, `chattering reading show ID`, `chattering reading add URL`; every launched agent's briefing names the command; the frog's `reading_list` and `save_to_reading` | `chattering`, `records.js` help, `server.js` `recordsHowToSection`, `extensions/frog.ts` |
| Where to find it: the book in the side column, *Reading* in the phone's bottom bar, **Shift+R** | `app.html` |

## Decisions, and why

- **One library per person, labelled by project, not files in each project.**
  A paper often matters to two projects; big PDFs do not belong in code
  repositories; and the library is the person's (their sign-ins fetched it,
  their marks are theirs). *Cost:* `ls` in a project folder does not show
  its reading; Chattering's views, `chattering reading PROJECT` and the
  briefing line do.
- **The extension, not a bookmarklet or a hotkey.** Only the browser holds
  the sign-ins that open a paywalled PDF, and only an extension may fetch it
  with them and send it home. *Cost:* an install (Developer mode → Load
  unpacked, until it is in the Chrome Web Store).
- **The extension asks for the least.** `activeTab` + `scripting` (the page
  you are on, only when you act), the Chattering address you give it, and
  all sites only if you allow it (a PDF on another site than its page).
  It holds one secret, a browser link (`hotkeys.js` kind `browser`): it
  opens `/api/browser/device/*` for its person and nothing else (not a
  sign-in, not the hotkey routes), and is unlinked from either side.
- **The same linking as the hotkey helper (design/93).** A code shown by the
  extension, approved on the Reading page signed in; one state machine, one
  store, two kinds that never open each other's routes.
- **Marks in the PDF itself, in a copy.** pdf.js's own editors (highlight,
  text, pen, image) are mature, work with a stylus, and write standard
  annotations: Zotero, Acrobat, a Boox see them. The original stays as
  saved. *Cost:* on the AINOTE the pen on a PDF is the web's pen (slower
  than the app's native nib that notes use, design/99); for writing at
  length about a paper, ✎ opens a note beside it with the fast pen.
- **Articles are marked by their words** (a quote with the characters around
  it), not by positions: a mark survives a re-extraction, and a quote that
  is no longer there is said so, not dropped.
- **Nothing a site wrote runs.** Readability's output is cleaned with
  DOMPurify (no scripts, styles, forms, frames), links open outside; a
  saved part is served with `Content-Security-Policy: sandbox`; an article
  is never served as a page.
- **This server fetches only the public internet.** A saved address that
  points at a loopback, private, link-local or tailnet (100.64/10) address
  is refused, after each redirect, and the connection goes to the address
  that was checked (no second DNS answer). It sits inside a home network
  and a tailnet: a link must never make it fetch its own services.
- **A bare link's article is extracted by a browser** when one is there
  (the Reading page asks the server for the page's HTML, parses it inert
  with `DOMParser` and runs Readability on it); the server's own extraction
  (Readability on its `JSDOMParser`) is the fallback for the CLI and the
  frog.
- **The guess files only when sure.** A wrong folder is worse than the
  inbox: "for anatomist?" is one tap.
- **Where you are is the server's, not the browser's.** Unlike the file
  viewer (design/104, per device), a reading place follows you between
  devices; that is the job.

## Added the same evening: an extension set up for its Chattering

*Maxime: "can I have it work without the Tailscale? … the DGX Spark is a
fixed machine in the local network."* A computer that stays at home reaches
Chattering by its address on the home network (`http://192.168.2.24:7433`),
with no Tailscale and nothing opened to the internet.

- **The copy handed out knows its Chattering.** `/api/reading/extension.zip`
  writes this Chattering's addresses (the one it was downloaded from, the
  public one, this computer's on the local network) into the manifest's
  `host_permissions` and into `server.json`: the browser asks nothing when
  it is linked, and the address is filled in, the others one tap away.
- **Where saves go and where the person reads are two addresses.** The
  extension may reach the computer by its local address while the person
  opens Chattering by its public one (signed in there): the server names
  that address (`app`) when a browser asks for a code and in its device
  view; the code is approved and items are opened there.
- *Cost of the local address:* plain HTTP inside the home network (the
  browser's link travels unencrypted there, as the app's own local sign-in
  does), and the computer's local address must not change.
- From anywhere without Tailscale (a laptop outside): not built. The way
  is the public address (`<name>.rockfrog.site`, design/92) answering the
  extension's routes only, with the link started from inside Chattering.

## Added the same evening: PDFs as files, and which project by judgement

*Maxime, with a screenshot of a downloaded paper open in Chromium
(`file:///home/…/From-explainable-to-interactive-AI….pdf`) and the button
answering "Only web pages can be saved": "make it so that .pdf like that
work too!"*

- **A PDF opened from a folder is saved.** The extension reads the file
  (`host_permissions: file:///*`, which does nothing until the person turns
  on *Allow access to file URLs* for it; the button says so and opens the
  setting the first time) and sends it. It has no address: the same file
  again is the same item by its bytes (`pdfSha`).
- **A PDF says which paper it is.** `reading.js pdfInfo` reads the DOI a
  publisher writes into the file (the information dictionary's `doi`, XMP
  `prism:doi` / `pdfx:doi` / `dc:identifier`, also inside compressed object
  streams) and the title of that same packet, without a PDF library. A
  file dropped, shared or opened from a folder then gets its details like a
  page would, and joins an item saved earlier with the same DOI. Never a
  DOI from the pages: a reference's must not pass for the paper's.
- **Some sites give a PDF only to the browser's own page loads** (ACM's
  Digital Library behind Cloudflare: a script's request, the page's own
  included, and even the browser's download manager get 403, measured on
  the Spark). Nothing is spoofed to get around that. The item is saved with
  its details (the DOI is in the address), and the extension says: press
  the PDF viewer's download button; for ten minutes the next PDF downloaded
  is attached to that item by itself (`downloads` permission,
  `background.js`). Or open the downloaded file and press the button: the
  DOI in the file joins the two.
- **Which project is a judgement, asked of a model.** Shared words filed
  that very paper (a review of human-AI interaction) under `predatorprey`,
  of which one word was known. Words now file only when the item names its
  project; otherwise, once the paper's details are known, the program
  `reading_project` (ai-programs.js: the item's title, source and abstract;
  the person's projects with what each is about) chooses one project or
  none, and says whether it is certain. Certain: filed. A guess: the inbox,
  its guess first. Asked on the settings model with thinking off, as the
  person (their own Pi on their own account), only when automatic names
  are on; every call is in the Programs pages, to be judged. Asked on that
  paper with the real projects, it answered "none; possibly chattering,
  bigspin".

## Changed since

- 2026-11-16, design/113: on a phone or tablet an item opens in a
  full-screen reader, in pages cut for the screen, with the pen on it.
  Marks on a paper are now kept beside it (`marks.json`, `ink.json`) and
  `paper.marked.pdf` is written from them by the server; the PDF viewer on
  a computer's page shows that copy and no longer marks.

## Not built yet

- The Chrome Web Store listing (one-click install) and Firefox (the
  extension is Manifest V3 and mostly portable; Firefox needs its own
  manifest keys and signing).
- The app's native nib on PDF pages (pdf.js's ink editor uses the web's
  pointer events). Notes beside the paper use it.
- Reading lists in the context finder (design/110): agents reach them by
  the CLI and the files today.
- Android: "Ask Chattering" on selected text (design/99 step 2) and sharing
  out.
- Sharing an item with someone else's library.
