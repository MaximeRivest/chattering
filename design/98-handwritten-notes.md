# 98 — Handwritten notes: a page to write on, kept in the project

## The ask (2026-10-10)

> I would like to have a very delightful way to take handwritten notes with
> my pen and the e-ink devices within a project and have them easily,
> automatically, well stored somewhere, and even turned into text so that
> they can be added to the project's intent and the to-dos. […] For now
> make sure that we have a space and a user flow to create notes and
> drawings […] but keep in mind, in the way you're architecting that, that
> we are able to pretty soon add help features and AI commands based on our
> drawings while we take the handwritten note. Ultimately a drawing canvas
> where I could get help with image generation, finishing my sketches, and
> bringing them back into the text in ways I can erase them.

Design/78 named the gap already: in the working cycle, step 6, "note things
for later", has no place. The pen was a way to *annotate* (the old ink over
a diff, removed with the file Gantt in 355d684); it was never a way to
*think*. This note gives the pen its own surface, and lays the format down
so the AI layers that come next attach to it without changing it.

## What a person does

*Since 2026-10-20 (design/103) a note is written with a pen **or typed**:
the button is ✎ Note on every device (and N), it opens as a page where a
pen has been used and as a typed note elsewhere, an empty page that gets a
key becomes a typed note, and a page takes typed text. New notes go to
`documents/notes/` (`~/notes/chattering/notes/`); the folders below are
where notes made before that stay.*

1. **Start.** ✎ beside `+ new` in the side list (shown once this device has
   used a pen, and always on the e-ink tablet), `▾ → ✎ Handwritten note`
   anywhere, or `✎ Handwritten note` in a project's files. One tap, no name
   to type: the note opens on a blank page, in the project in scope.
2. **Write.** The pen writes, its width following its pressure. The finger
   scrolls (1:1, no fling on e-ink); a hand resting on the screen while the
   pen is near writes nothing. The mouse writes too. Tools: Pen, Eraser
   (touches a line, the whole line goes; the pen's eraser end works too),
   three widths, Undo/Redo. ⋯: paper (blank, lines, grid, dots), Draw with a
   finger (for a phone without a pen), Add a page, Download this page as a
   picture, the conversation beside, keep under Open files.
3. **Pages.** A4-shaped pages one under the other. Writing on the last page
   puts a fresh one below it, so there is always somewhere to go on.
4. **Nothing to save.** It saves itself a moment after the pen stops, on
   leaving, and when the tab hides. No connection: the note is kept on this
   device and sent when the connection comes back (and offered back, merged,
   the next time it opens here).
5. **Find it again.** It is a file: under Open files in the side list (✎),
   in recent files, in the project's `documents/handwritten/`, beside a
   conversation (☷). Tap the title to name it; the file keeps its dated name
   so links never break.

## Decisions

**A note is a file, `<name>.ink.svg`.** Not a database row, not a special
store. Files on disk are the truth here (design/78); a file gets Git, file
history, recent files, open files, sharing, the side panel and agents' tools
for free, and it outlives Chattering. SVG because every browser, file
manager, GitHub page and image tool shows it as what it is; a model can be
given it as a picture by any of them.
*Rejected:* InkML (the W3C ink format: exact, but nothing displays it);
a JSON file (nothing displays it, agents see numbers); Markdown with ink
blocks (couples the pen to the MRMD editor; a Markdown page can embed the
note instead, `![](handwritten/2026-10-10-1405.ink.svg)`, which already
renders).

**Inside the SVG** (`ink-format.js`, read and written by the page and the
server with the same code):

- one `<g data-ink-page>` per page, 1000 × 1414 units (A4's ratio) whatever
  the screen, so a note written on the tablet reads the same on the phone;
- per stroke a `<path>`: the centre line (absolute first point, relative
  steps, a tenth of a unit: about 0.02 mm), `data-p` one pressure digit per
  point, `data-t` start time (ms) and duration. Outside Chattering the path
  is drawn as a plain line in `currentColor`; inside, as a filled outline
  whose width follows the pressure;
- `data-pen` on a stroke: which pen drew it (design/99; absent = the
  ballpoint), with `stroke`/`stroke-opacity` written for other viewers only;
- `<desc data-ink-text>` per page: the page as text, once something reads it
  (reserved now, see below);
- **anything else is kept verbatim**: a page's other elements go to its
  `data-ink-layer="extra"` group and come back out unchanged, as do unknown
  top-level elements. That is where later layers live.

Unchanged notes serialise byte-for-byte the same, so opening and leaving a
note never makes a commit-worthy change.

**Where notes go.** `<project>/documents/handwritten/`, beside the Markdown
documents (`documents/`, design/30): a plain folder people, Git and every
agent in the project find without being told. Without a project:
`~/notes/chattering/handwritten/`, durable like the memory. Names come from
the person's clock: `2026-10-10-1405.ink.svg`, created exclusively, so two
pens in the same minute make `-2`, never one note over the other.

**Colour, texture and pen input (Android 0.3.24).** Tap the active favourite
again for the six instrument families. Names stay under the swatches, and
also under the favourites on monochrome devices. Custom colours show the
nearest palette name with ≈; the hex entry is exact. The tablet maps the
colour to a grey only at paint time. Other screens and exports use RGB.
The three slots, recent colours and named presets live on this device;
each stroke carries its recipe overrides so another device needs no presets.

- `ink-format.js` is the shared catalogue. Keep `InkOverlay.penFactor` and
  `tiltGain` aligned with it. A fast nib approximates the wet line. Settled
  grain is a deterministic paper pattern; wash accumulates on successive
  strokes, not a fluid simulation. Brush pressure adjusts the response, not
  the measured pressure. Stability affects new input only.
- The ordinary path remains the editable centre line. `data-brush` holds
  optional tuning; `data-samples` stores accepted stylus samples as integer
  tuples `[dx10,dy10,pressure1000,ms,tilt,azimuth,twist]`, relative to the
  first point. Angles are degrees, tilt from upright, azimuth clockwise from
  right; −1 means unavailable. Android reports orientation, not barrel twist.
  Browser zeros cannot distinguish an absent sensor from an upright pen.
  Actual samples add space and reveal timing; treat the SVG as handwriting,
  not an anonymous picture. Use PNG to share just pixels. Tilt shading follows
  distance along the path, so simplifying the centre line retains its dynamics.
- Select → Adjust operates on a pen-only selection. Scaling and rotating
  transform both the centre line and relative sample vectors. Use pen takes
  the active favourite's width, colour and instrument. Like a move, this
  replaces the selected marks on top, as one undoable operation. Typed text
  remains separate and editable. It does not yet rotate with pen selections.
- **Graphite (Android 0.3.25).** Pencil, graded graphite, colour pencil and
  charcoal use a fixed soft pressure curve. They neither read nor teach the
  rolling handwriting calibration. Replay uses pressure and tilt interpolated
  by distance from the original `data-samples`, not the simplified ten-level
  pressure path. Without samples, use the path. Inclination sets contact
  spread, and azimuth projects its long axis across the stroke. Width, local
  pigment density and the darker working edge change along the line. This
  also changes how existing sampled pencil marks look without rewriting them.
  A handful of translucent contours and seeded flecks make up one editable
  stroke. The native live nib approximates its density per motion batch; the
  final contours, texture and edge appear on lift. This is not a simulation
  of lead wear or paper deformation.
- **Pen lab & natural media (Android 0.3.26).** Tap the current favourite
  again → Pen lab, or lasso one pen stroke → Pen lab. The lab starts with
  the current pen over a copy of the recorded gesture. Step between strokes,
  draw a temporary test, scrub or replay it, adjust the tip, or use Match
  original. Scratch gestures are never edits. Save preset stores a local
  recipe. Use this pen changes the active favourite. Apply to stroke replaces
  just that original in its stacking position as one undoable operation; a
  remote move or deletion invalidates the target instead of resurrecting it.
- `ink-format.js` projects the measured contact onto the path normal and
  estimates velocity from sensor times, not the number of paint frames.
  `ink-media.js` converts the samples to translucent SVG contours and paper
  flecks for all 27 instruments. The editor caches these paths per immutable
  mark and reduces detail at small scales. Graphite, pastel, crayon and
  charcoal sample the same world-coordinate paper field. Ink pools, changing
  nib angle, brush loading and flexible tufts are approximations, not a
  fluid or wear simulation. The Android panel shades historical segments
  separately within one update; final texture arrives at lift. Pen lab uses
  browser input, not the native overlay over the note.
- Page → **Download vector SVG** bakes the full-resolution ink into SVG
  paths for other viewers. Its hidden editable paths are the source on
  re-open. More detailed and larger than the regular note. This does not
  turn unrelated imported images into vectors. Page → **Download mixed SVG**
  makes a separate single-page `.ink.svg`. Each
  textured mark becomes a transparent PNG at up to 2× (2048 px long edge),
  in its original stacking order alongside vector lines and text. Its hidden
  source path remains in the file. Reopening uses those paths; a normal save
  drops the disposable rendered images. Ordinary synchronized notes never
  carry these bitmaps. The 24 MiB note limit also applies to art exports.
  Reload clients after updating the server; older editors do not preserve
  the new per-stroke attributes. `test/ink-art.test.js` exercises both paths.

**Pressure (Android 0.3.27).** Pen lab → Calibrate records one light,
normal and comfortably firm pass. A finger, mouse, short tap, constant sensor
or indistinguishable pressures cannot install a profile. Drop the first and
last tenth, take each median, require ≥2 percentage points separation. Try
again or cancel without changing the active pen. Saving keeps only the three
numbers in device storage; the pad never becomes a note. A personal curve
replaces automatic handwriting normalization for pressure-responsive tools;
technical pen and highlighter remain independent. Without calibration the
art instruments use the studio curve (6%, 32%, 70% input); writing keeps
its existing calibration. The meter reports response before tilt, opacity,
grain, load and flow, not pixel darkness.

The curve maps the three anchors to 3.5%, 43% and 90%, reserving the rest
for the sensor extremes. Monotone cubic interpolation runs on both the
native overlay and page. Sensitivity changes the shared curve; Width and
Darkness set separate pressure gains, 0% holding a channel steady. Tilt and
speed remain independent. The low-end tone floor is reduced for dry media;
new grain on the native panel uses 256 coverage levels instead of 16. This
is spatial dithering, not 256 physical grey levels. A faint stroke may be
hard to see in binary mode. Each new stroke snapshots its curve; unmarked
strokes retain the older response. A hub returning `inkPressure:1` is
required to activate the new fields. Restart and reload every editing client
before using them. Tests: `test/ink-pressure.test.js`.

**Drawing with an agent.** In the note, lasso ink → Ask. The picture now
travels with the box in note coordinates and, for a short list, the stroke
numbers. Treat those as hints, not permission to erase a particular index:
the page might have changed on another screen. The existing note stays open.

- `ink_view({path,page:1})` returns a PNG plus a revision, numbered spatial/
  temporal groups, their `[left,top,width,height]` boxes (y down, including
  negative canvas coordinates), and selection tickets. A group is a guess,
  not an object. Use a smaller `box` to inspect crowded areas.
- `ink_select({path,box})` highlights all pen lines completely inside that
  box. For exact lines, use `strokes:"1-3,7"` and the `revision` from view.
  Selecting does not edit anything. A ticket is tied to the original lines,
  page and note; the hub checks the full marks again before committing.
- `ink_draw({path,selection,shapes:[{d:"M10 20Q50 0 90 20",width:3},
  {circle:[50,40,12],fill:"#e53935"}]})` proposes replacing the selection.
  Omit selection to add. `shapes:[]` with a ticket proposes erasure. The
  result includes an image unless `quick:true`. To continue a live draft,
  include the **latest** returned `draft`; use `revise:true` to replace its
  geometry rather than append. Stop if interrupted. The tool also accepts
  ellipse, rect, freehand pressure points, SVG arcs and compound paths with
  even-odd holes. An optional transform is `[dx,dy,scale,rotationDegrees]`.
- `ink_preview({path,draft})` shows the proposal on today's page without
  saving. `ink_apply({path,draft})` saves it once. `cancel:true` discards it.
  `ink_apply({path,undo})` reverses a saved edit if its marks are still there.
- On the writer's screens, **Draft** finds the proposal, **Original** compares,
  **Stop** invalidates it, **Keep** commits. Page → **Undo last agent drawing**
  is independent of normal pen undo. Pending sketches are private to that
  person, not exported, and expire after 10 minutes (90s for partial calls).
  Only one proposal per file. A collaborator sees the normal saved edit.

`extensions/ink.ts` and `harness/terminal/chattering-mcp.js` share
`ink-tools.js`. In full Pi sessions `ink-stream.js` listens for complete
shape objects as arguments arrive (path first). A partial proposal cannot
be committed. Ask-mode Pi waits for tool approval. MCP bridges send one
finished batch at a time; only full access offers mutations there. No raw
SVG elements, files or programs are accepted by the drawing endpoint.
`ink-geometry.js` compiles to ordinary pen marks, not a new file format:
curves are sampled, fills and two-colour vertical gradients use marker rows.
They cost more strokes than a filled SVG object but still move and erase
with the same tools on every device. `ink-picture.js` renders the same material
paths and typed text locally with resvg WASM. Page rulings and custom
SVG extras aren't reproduced in that preview. Extras remain in the file.

`POST /api/ink/drawing` shares the ink peer's actor and ordered write queue.
Non-target strokes survive, conflicting moves/erasures fail, and a successful
save is published as one ordinary edit. Recovery inverses in the hub's
`ink-undo.sqlite` are restricted to the same person, path and note identity;
up to 20 per note for 30 days, pruned on writes. No undo record means no
write. See `test/ink-drawing{,-browser}.test.js` and `test/accounts-e2e.test.js`.

**Two devices, one note (live since 2026-12-25).** Open the same `.ink.svg`
on two screens of one Chattering server. A finished line goes to the other
screen on pen-up, before autosave. Both the native overlay and a browser
pen keep a 40 ms window to join a broken contact. A temporary line can
travel even sooner, during contact. On receipt only the new line is painted,
without replacing the canvas or moving the reader. Erasing, undo, redo,
lasso moves, typed blocks, title and paper follow the same path. Undo is
local to the pen that made the edit; it is not pushed onto another screen's
undo stack.

- Moving pen: opt in with `preview=1`. `screens` tells the page how many
  screens are on this file, including this person's own, and whether any
  other screen speaks previews. When someone can see them, send `wet` on
  contact, up to every 8 ms as samples arrive, and on lift. Each segment
  overlaps the last one by one point, bounded to 128 points. The server
  validates each batch, supplies its own socket id and relays to the other
  viewers only, skipping congested recipients. On pages each moving pen
  has its own temporary layer. On the infinite canvas they share a layer:
  paint each segment once, retaining batches to reproject when the camera
  moves or another pen lifts. Never draw a straight line across a missing
  batch. Bound the replay cache per pen (trim the oldest half at 65,536
  samples or 8,192 batches); the full final edit arrives separately. It
  replaces the preview; `dry` (cancel), disconnect, leaving the page or
  two seconds of silence clear it. Motion never enters the note, undo,
  drafts or history.
- Receiving screens present incoming motion and the tip together on the
  next `requestAnimationFrame`, never on a timer or once per packet. A
  stroke keeps its ordered batches and a count of those already painted;
  reprojection only replays that prefix. Pages discard batches after
  painting. A finished edit or `dry` retires pending motion immediately,
  so the next frame cannot resurrect it. Hiding the tab drops previews,
  not edits. Only the large **incoming preview** canvases request software
  drawing (`willReadFrequently`, a hint, not a guaranteed backend). On the
  Spark, Chromium stalled in `CanvasRenderingContext2D::FinalizeFrame`
  waiting for GPU work even though the socket handler took under a
  millisecond. Frame batching alone didn't fix that. Test with a visible
  high-DPI board and real GPU acceleration, not just a socket listener.
  The local pen, pointer overlay, saved ink and camera keep their own paths.
- The Android bridge (`setInkPreview`, `fileInkPreview`) only sends for
  this note's session, after drawing on the fast layer. Old apps keep the
  local fast layer by default; the in-visit option for the browser pen is
  slower on e-ink. From 0.3.23, during live pointing Android 11+ asks for
  unbuffered pointer events **only while hovering over the writing area**.
  The touch overload does not cover hover; the source-class overload also
  affects fingers, so reset it on exit, down, focus loss and teardown.
  Keep one call in flight per stream, sending the latest hover position or
  a batch of ink as soon as the bridge is free (8 ms minimum interval for
  moves). Do not throttle native hover again in the browser. A pause must
  deliver the last position without requiring another move.
- With `screens.cursor`, `cursor` / `cursorOff` carry pointing, not edits.
  During writing the tip comes from the last `wet` point instead. A small
  separate canvas follows the tip and hover trail; fading the trail must
  not clear the board or replay a line. The e-ink writer's local ring is
  off by default and independent of the audience. Measure input-to-receipt
  and preview cadence separately from edit acknowledgements: neither is
  the physical pen-to-display time.
- `ink-changes.js`: diff only the affected page. Sets of immutable lines and
  typed blocks, keyed as in `ink-format.js` (a move removes and adds). Never
  merge arbitrary text ranges inside SVG, or send the entire file per line.
- `ink-live.js`: one ordered stream per file at `/api/ink/live` (WebSocket).
  Joining checks file access as the reader. Only writers can post edits.
  A join gets the disk checkpoint if the hash changed, then every pending
  edit in order. A save is queued with the edits, not raced against them:
  after 1.4 s quiet, at most 5 s of continuous writing, or on a flush. The
  last writer's actor compares and atomically replaces the SVG; a changed
  disk base is read again and pending edits applied over it. History and
  file activity follow as for other editor saves. No second durable note.
- `ink-live-client.js`: show local edits immediately. A receipt orders an
  edit; only a saved acknowledgement releases it. On reconnect replay
  unconfirmed edits by screen id and number. Retry over HTTP on the same
  route if the socket is unavailable, starting 100 ms after the first lift,
  not after a pause. A `legacy-pen` update tells a viewer that the other
  screen still posts entire files, not live strokes. The Live button reports
  the number of connections and last edit round trip (not display latency).
  Local recovery stores only that
  screen's changes, including erasures. The server keeps the last 4096
  screen receipts in memory, not in the SVG. A file-activity event, waking
  the tab and the socket heartbeat also check for outside writes.
- Tests: `test/ink-live{,-browser}.test.js`, `test/anywhere-browser.test.js`
  (the shell and actual encrypted tunnel), `test/accounts-e2e.test.js`
  (the writer's own computer account).

**How the pen is made fast** (second version, same day; the first felt
slow and lost lines). It follows the work already done for pens on this
machine: the AINOTE 2 handwriting keyboard (`~/Projects/iflytek/
handwriting-ime`: `fastink/`, `research/ebc/README.md`, `CLAUDE.md` "The
EBC fast-ink layer") and the reMarkable inks (`remarkable_customization/
meridian/src/ink.rs`, `inkpen/`). Their finding: on e-ink the delay is the
panel's update, not the app. A browser canvas (tldraw, and the first
version of this page) takes the slowest path: compositor, full frame, slow
waveform. What made the keyboard's pen feel fast was a nib drawn straight
onto the panel's overlay.

1. **On the Android app, the app's nib draws the live line.** On a Rockchip
   e-ink panel (`/dev/ebc`, the AINOTE 2) it is the keyboard's C nib
   (`android/app/src/main/cpp/ebc_nib.c`, from `fastink_ebc.c`): one pen
   event with its history is one polyline, one small rectangle, one update
   on the fast overlay waveform, a radius per point for pressure. Every
   invariant from there is kept: query first (Y8, bounds), rebuild the clip
   on every pen-down (the window moves without telling), clear and submit
   before disabling, drop the overlay when the window loses focus, turn
   coordinates for rotation. Elsewhere (phones, the emulator) the app draws
   the line as a view with unbuffered input. The page gets the line when the
   pen lifts, paints it, says so (`strokeDrawn`); the app wipes its copy only
   once the pen has rested 450 ms, so nothing blinks while writing and the
   panel never shows two copies (the keyboard's "stroke shadow" lesson).
2. **Wet, then set** (meridian's ink.rs). While the pen moves, the line is
   the raw samples, latency first. On lift it settles once
   (`ink-format.js settle`): samples under 0.6 px apart dropped (a slow pen
   floods one spot), a follower that goes half way to each sample (kills
   digitiser jitter), pressure low-passed, then simplified. The file stores
   the settled line.
3. **The look** (meridian, inkpen): a Catmull-Rom curve through the stored
   points, a disc at each joint that turns and the tangent band between
   neighbours, filled once (no seams, any corner); width from pressure on a
   sine ease (mid pressures matter most); ends tapered over a short run-in;
   a tap is a dot a little wider than the line.
4. **The page in a browser.** `pointerrawupdate` where there is one (the
   web's unbuffered dispatch), coalesced samples otherwise; the live layer's
   canvas asks for low latency (`desynchronized`); the browser's predicted
   points fill the last frame on screens that are not e-ink. Finished lines
   are painted on a canvas per page, one fill each; the eraser repaints only
   around what it took; pages far from the screen give their canvas back and
   are painted again in 5 ms slices when they come near. The paper and any
   added layer stay SVG under the ink; the added layer is built from the
   parsed file with an allow-list (shapes, text, pictures with data: or
   relative addresses), so a note an agent wrote cannot run code here.

**Measured** (headless Chromium, main thread slowed 4×, a note of 3 pages ×
450 lines; the tablet itself was off): raster work for 10 new lines and a
scroll fell from 166 ms to 49 ms; main-thread time per line and per pen
event is the same as before (under 1 ms per event in both); opening the
note 0.97 s against 0.86 s (the first page is painted before it shows). On
the Android emulator: stylus lines go through the app's layer, reach the
file, and a finger scrolls without writing (`test/ink-android-emulator.test.js`,
opt-in).

**The bug that made the first version feel broken.** Maxime's first note
from the device held two strokes of one point each, 7 and 9 ms long. On a
touch screen the browser first gives the pen to the element under it; the
page taking the pen made that element report a lost capture, which bubbled
up and was read as the pen lifting. Every line ended after its first point.
Only the page's own capture counts now; a test reproduces the sequence.

## What comes next, and where it plugs in

Each of these is a layer on the same file; none needs a format change.

1. **Read the writing.** A FunctAI program (design/74) `ink_read(page) →
   { text, todos, decisions, questions }` takes the page as a picture
   (`InkNotes.pageImage(i)` already renders one; the server can render the
   SVG the same way) and writes the text into the page's
   `<desc data-ink-text>`: the note becomes searchable and grep-able by
   agents with no other file. A Settings switch per kind of automatic call,
   as for titles (TODO.md §3). The local handwriting service of the e-ink
   keyboard (iflytek/handwriting-ime) is the fast alternative for plain
   text; a vision model is the one that reads diagrams and arrows.
2. **Into the project.** The read text feeds project memory like a
   conversation does (an evidence leaf per note page, with a path back to the
   page), so intent and to-dos can cite "handwritten, 10 Oct, page 2". A
   to-do written by hand shows in the project's to-dos with its page.
3. **Select and ask.** A lasso tool gives a selection: strokes (exact) and a
   picture of the region. AI commands (the `J` menu, ai-commands.js) get an
   `ink` surface: "turn into text", "make a diagram", "explain", "send to a
   conversation" (the picture attached to the composer, the note beside).
4. **The AI draws back.** What a model adds — a generated image, a cleaned
   diagram, typed text placed on the page, a finished sketch — goes in the
   page's extra layer as elements marked `data-by="ai"` (with the command and
   model), drawn in `--ink-ai`, never mixed with the pen's strokes: the
   eraser and undo treat each addition as one object, and "remove what the AI
   added" is one filter. The pen layer stays only what the hand wrote.
5. **Typed text on the page**, and moving a selection: built (design/99 for
   the selection, design/103 for typed text, which has its own layer,
   `data-ink-layer="text"`, and merges as a set like the strokes).

## Trade-offs, stated

- **Stroke eraser only.** Touching a line removes the whole line, as in
  most note apps. A partial eraser splits strokes and breaks the "strokes are
  never changed" property the merge relies on; it can come later as "erase
  = remove + add the remaining pieces".
- **Width follows pressure inside Chattering only.** Outside, the SVG shows
  each stroke at its nominal width. Storing outlines would double the file
  and lose the centre line that reading and merging need.
- **Coordinates rounded to a tenth of a unit, and lines simplified**
  (Douglas–Peucker, 0.3 units, pressure-aware) before saving: about half the
  points of the raw input, invisible at any zoom. A note stays small (a dense
  page is ~100 KB); the editor's size limit is raised for notes (24 MB) so a
  long notebook can never become unopenable.
- **Motion is a preview.** While the pen moves the fast layer stays local;
  remote ink can briefly differ in shape or pressure until the pen lifts.
  The extra traffic and rendering are only needed with another viewer.
  Live viewing requires a working socket to the same server;
  two separate installs do not replicate working files. Updating a typed
  block replaces the block, not individual characters: concurrent rewrites
  of one block can keep both versions.
- **Not validated on the e-ink tablet yet.** It was off both times. The C
  nib is the keyboard's, already proven there, with one change (a radius per
  point); the app around it is tested on the emulator, which has no e-ink
  overlay. It needs the next app release (0.3.7) and a session on the device.
- **`/dev/ebc` is an open door on that firmware, not a public API.** The
  earlier review advised using it for measurement only. The app uses it only
  where it opens and answers as the keyboard found it (Y8, bounds), and
  draws as a view everywhere else; if a firmware update closes it, the pen
  keeps working, slower.
- **The live line and the settled line differ slightly**: raw samples while
  writing, smoothed after. On e-ink the app's copy stays until the pen
  rests, so the change shows once per pause, not per line.
- **The page paints from a canvas**: zooming will need repainting at the new
  size (cheap: each line's shape is kept); a page far away is blank for a few
  milliseconds when it comes near on a slow device.
- **A finger never writes by default.** A phone without a pen turns on
  "Draw with a finger" once (remembered on that device).
