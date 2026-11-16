# 113 — The reader: the whole screen, pages cut for it, the pen on it

*2026-11-16. Maxime: "I want to improve the reading experience on the phone
and the e-ink tablet by a lot. I want the content to be full screen when
reading and still be able to flawlessly take notes / highlight / scribble on
it. I want it to be reflowed / paginated for each screen size I have (e-ink
iFlytek and Samsung Z Fold) most delightfully."*

## The job

*When I sit down to read what I saved (design/111), give the whole screen to
it, cut into pages made for the screen in my hands, turned with a thumb; and
let me mark it as I would paper: highlight, write in the margin, circle a
word, without a mode to enter or a toolbar to fight. What I mark on one
device is there, in the right place, on the others.*

What people use for this, and what each gets right: Kindle and Apple Books
(text flowed into pages of the screen, a tap to turn, type you choose);
reMarkable and Kindle Scribe (the pen writes at once, with no tool to pick;
a highlighter that snaps to the words); KOReader and k2pdfopt (a paper's
page cropped of its margins and walked column by column on a small screen,
never re-typeset: an equation stays the equation); Readwise Reader (marks
that follow you between devices). The library was nine items on the day
this was asked: six papers as PDF, one article, two bare links. Papers come
first.

## The screens (measured)

| Screen | Pixels | In css pixels | What fits |
|---|---|---|---|
| AINOTE 2 (e-ink) | 1920×2560, 10.65″ | about 1280×1707 | a paper's whole page, margins cut, at about its printed size |
| Z Fold, open | 2448×1848 | 932×704 or 704×932 | the full width of a page, half its height at a time; or a column |
| Z Fold, cover | 1248×1972 | 475×751 | one column of a two-column paper, readable; an article in pages of ~24 lines |

## What it is

| Piece | Where |
|---|---|
| The reader: one layer over the whole app; opens by itself for an item on a phone or tablet, by **⛶ read** (or **F**) on a computer | `reading-reader.js`, `reading-reader.css`; `reading-ui.js` `openFull`, `kit` |
| An article in pages of the screen: CSS columns, one page (or two side by side on a wide screen) shown at a time; type size, face, line spacing, margins, justified or not, kept per device (**Aa**) | `articleView` |
| A paper in pieces of the screen: each page drawn by pdf.js at the exact size needed (only what the screen shows), its white margins cut, walked in reading order | `pdfView`, `analyse` |
| What is on a page, without reading a word: a 640-pixel picture of it, its ink projected on both axes: bands with white across between them, a gutter down the middle of a band set in columns, a figure or table across the page split from the columns under it; the strip down a side (arXiv's stamp, line numbers) and the running head, page number or publisher's tab left out of the walk | `analyse` |
| Which pieces: the whole page if print comes out at three quarters of its paper size or more (the tablet); else the full width, a screen's height at a time (the Fold, open, on its side); else region by region, each as wide as the screen (a column at a time: the cover screen). A screen ends on white between two lines; what is left never makes a sliver. The person can choose (**▭**) | `stepsFor` |
| Turning: tap the right or left third, swipe, arrow keys, space, the wheel, the volume keys (app 0.3.17); a tap in the middle shows the bars (pages, overview, type, done); Back or Esc leaves | `tapped`, `key`, `MainActivity.kt` |
| The overview (**▦**, a tap on the line at the foot, **O**): a paper's pages small, with the marks drawn on them and the page the reader is on outlined; the contents (a paper's own bookmarks, an article's headings) with where each is on this screen; the marks. A tap goes there | `openOverview`, `thumbs`, `outline` |
| After any leap (the overview, the slider, a mark): **↩ back to p. 12** stays at hand for eight pages | `jump`, `.rr-backpill` |
| With the tools: the page small with its pieces outlined and this one filled (a tap on a piece goes to it); ‹ › step a whole page of a paper; a hairline along the bottom edge shows how far through | `paintMini`, `.rr-prog` |
| White around the words: a share of the screen (4% beside a paper's print, 7% beside an article's text by default), never a sliver | `stepsFor`, `articleView layout` |
| Marking by selecting: a long press selects words; Highlight / Note / Ask, as before (on a paper: pdf.js's text layer over the picture) | `offerSelection`, `markRange` |
| The highlighter: drawn over words, it becomes a highlight of those words (whole words, the lines it crossed), not a drawing; off any text it stays a line | `highlightFromStroke` |
| The pen: a stylus always writes, whatever the tool (a finger turns pages; a palm is ignored); without a stylus, choosing a tool lets the finger or the mouse draw. Eraser (whole lines), undo (two-finger tap in the app) | `down`, `finishStroke`, `eraseAt` |
| On the e-ink tablet the line under the pen is the app's fast nib (design/99): the reader gives the app the screen, tells it what covers the page, and takes each finished line | `syncNative`, `acceptPacked` |
| A pen line on a paper: its page and its points in the page's own units (points from the top left). Exact on every screen | `ink.json`, `reading.js normalizeStroke` |
| A pen line on an article: the character of the text it was drawn at, the words there, and its points in ems from that character. Lines written within 2.5 s and 7 em of each other share their character, so a word or a sketch moves as one | `articleView anchor` |
| A highlight on a paper: its words and where they are (one box a line, in the page's units), by id | `marks.json` `pdf.list`, `reading-store.js mark` `pdfAdd`/`pdfChange`/`pdfRemove` |
| The marked copy: `paper.marked.pdf` is written by the server from the paper as saved and the marks beside it (pdf.js in Node: real Highlight and Ink annotations), 2.5 s after they change and at once when the file is asked for. Never stacked on an older copy | `reading-export.js`, `reading-store.js exportSoon`, `flushExport` |
| Where the reader is: an article's first character on the screen (`place.offset`), a paper's page and the height on it (`place.page`, `place.top`); each screen opens on the page of its own that holds it | `reading.js normalizePlace` |
| For agents: `notes.md` says the highlights' words and notes as before, and where the pen wrote (the pages of a paper, the words of an article) | `notesMarkdown`, `inkPlaces` |
| The app (0.3.17, written, not yet built): the system's bars step aside, a phone's screen stays on while pages keep turning (ten minutes after the last), the volume keys turn | `MainActivity.kt` `setReading`, `dispatchKeyEvent` |

## Decisions, and why

- **A paper's pages are never re-typeset; they are cut and walked.** A
  paper is its layout: equations, tables, figures beside their captions.
  Every way of turning a PDF back into flowing text loses or invents some
  of it, and a reader who cannot trust an equation stops reading. Cropping
  and walking is exact, needs no model, and keeps the pen's lines exact too
  (they are geometry on the page). *Cost:* on the cover screen, text set
  across the full width of a page (a one-column paper, a title block) is
  small: there the choices are the phone on its side, unfolded, or a
  flowing-text view (below, not built).
- **The marks live beside the paper, and the marked PDF is written from
  them.** Before (design/111) pdf.js's own editors wrote annotations and the
  browser uploaded the whole PDF again after each pause: 38 MB for one of
  the papers saved, from a phone. Now a mark is a few hundred bytes, two
  devices marking at once add up (sets by id), every screen draws the same
  records, and the server writes the PDF. The promise holds: any PDF reader
  shows the marks. *Cost:* in the PDF a pen line has one width (the records
  keep its pressure), and a highlight's note is in `notes.md`, not in the
  PDF.
- **One place marks: the reader.** The PDF viewer on a computer's page now
  only shows the paper (with its marks, from the marked copy); marking is
  the reader's, on every device. Two tools writing the same marks two ways
  could not be kept in step. *Cost:* pdf.js's text boxes and picture stamps
  are gone (no item had any: no library held a marked copy on the day of
  the change). A marked copy an older reader made stays as it is until the
  item is marked again.
- **A stylus needs no mode.** With a pen in the hand, the pen writes and
  the finger turns the page; that is how paper works. Tools exist for what
  the pen should do (write, highlight, erase), not for whether it may.
- **The highlighter makes highlights, not paint.** What a person means by
  dragging a highlighter over a line is "these words". Kept as words, the
  mark reflows with the text, is quoted in `notes.md` for agents, and can
  carry a note. Only a highlighter stroke over no text stays a stroke.
- **Ink on flowing text is tied to its word.** An underline, a circle, a
  word written in the margin beside a line: each has a word it is about.
  Kept as "this far, in ems, from that character", it is where it belongs on
  a screen that breaks the lines elsewhere, and scales with the type size.
  *Cost, stated:* a drawing that spans several lines keeps its shape: after
  the lines break elsewhere it still starts at its word, but a long
  underline may run past the line's end and a brace may bracket other
  lines. A note written in a wide margin lands over text on a screen with
  no margin. (Turning long strokes along text into text marks, and margin
  writing into notes beside their paragraph, is the next step.)
- **Where you are is a word, not a page number.** Pages are per screen:
  "page 12 of 87" on the cover is "page 3 of 14" unfolded. The first
  character on the screen is the same place on both.
- **Pages, not a scroll, on these devices.** E-ink cannot scroll; a thumb
  taps more easily than it drags; a page that does not move can be written
  on. The scrolling views stay on the computer's page and beside a
  conversation.
- **Only what the screen shows is drawn.** A page is rendered by pdf.js
  through an offset viewport into a canvas the size of the screen: sharp at
  any zoom, light on a tablet's memory, and a 38 MB paper is read by ranges.
- **A css pixel is taken to be 1/160 inch** when deciding what is readable
  (true within a few percent on the Fold; the tablet's is unknown from the
  page). If the tablet shows the whole page too small or steps when it
  should not, the choice under **▭** overrides it, per device.

## Changed the same day

*Maxime, after a first read: "seems fine but I want easier overview and page
navigation too, and the text is very close to the edge, it feels a bit
meh."* The first cut left 8 pixels beside a paper's print and 20 beside an
article's text, and getting around meant the slider behind a tap. Added:
the overview, the way back after a leap, the small page with its pieces,
the page steps, the hairline, and margins that are a share of the screen.

*Then: "when I have in Chattering the links to scientific papers, could I
open them into this reading mode, or save them for later in my reading
list?"* A cited paper's card and each line of a reference list (design/97)
now offer **Read it** (saved and opened in one action; on a phone the
reader opens on it as soon as its PDF is there, and closing it goes back to
the conversation) and **Save for later**; a paper already on the list says
so and offers to open it. It is saved by its DOI (the papers database gives
its details and an open copy of the PDF when there is one; tried on an
arXiv, a PLOS and an NEJM paper: all three came as PDFs), filed under the
project of the conversation it was cited in. `citations.js` `actsHtml`,
`readingAct`; `reading-ui.js` `read`, `library`.

*Then: "accessing the menu is a little wonky, what is the supposed UX? I am
reading and I want the pen, what do I have to do?"* It was: tap the middle,
tap Pen, draw; tap the middle again, tap Turn pages. Four taps there and
back, behind a hidden bar, and with the pen in hand a fingertip that rolled
more than 5 pixels drew a dot instead of opening the bar. Now **the pen has
its own corner** (bottom left, in the page's margin, always there): without
a stylus one tap takes the pen (the finger draws; highlighter, eraser and
undo sit beside it; a tap on a side still turns the page) and one more puts
it down; with a stylus the pen writes without asking and the corner only
chooses the tool. A fingertip may roll 12 pixels and still be a tap. The
middle of the page keeps what is not the pen: pages, overview, type, done.

## Checked, and not

Checked in a real Chromium at the three screens' sizes
(`test/reading-reader-browser.test.js`, `test/reading.test.js`): the pages
and their turning, the place across screens, a pen line following its word
through a reflow, the highlighter on an article and on a paper, eraser and
undo, the app's pen through a stand-in for its bridge, the marked copy read
back with pdf.js, the computer's page. Looked at on the real papers of the
library (two-column ACM, Neuron with a figure beside its caption, a
one-column journal).

Not checked: the real devices. The tablet was off the network that day; the
phone was locked. The pen's latency on the e-ink panel, long-press selection
under Android's own menu, and the fold changing while reading are to be
tried by hand.

## Not built yet

- **A paper as flowing text** (for the cover screen, and for one-column
  papers on any phone): arXiv's own HTML where a paper has it, a document
  model on lambda for the rest, the original page one tap away from every
  paragraph, marks carried between the two by their words.
- Long strokes along text becoming text marks; margin writing as notes
  beside their paragraph on screens without a margin.
- Pinch to zoom into a figure.
- The pen's lines shown in the scrolling article view (computer, beside).
- Reading the handwriting (so `notes.md` can say what was written).
- Offline: pages and marks need the computer reachable; marks made while it
  is not are retried, not kept across a reload.
- The app release (0.3.17): bars, screen, volume keys; it also carries
  Share → Chattering (design/111), which the released 0.3.16 does not have.
