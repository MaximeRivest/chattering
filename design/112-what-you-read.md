# 112 — What you read: the reply's reading, sent with the next message

*2026-11-12. Maxime, after a day of gaze tracking on the DGX Spark
(~/Projects/gaze): "automatically create a little context bundle that would
be sent to the AI alongside every user message that says what the user have
been doing … only related to things that the user have read in that
conversation." Then: "make sure the prompt is very harsh about the user's
attention because the models are producing too much words … the role of the
model is not to say hey user you have not read carefully what I said … the
role of the model is to say things in a way that the user will want to read
them and will digest them." A prototype, for the Spark first.*

## What it does

Switched on per device (Settings → model → conversation answers: "tell the
AI what I read of its last reply"), every message sent from the composer
ends with a `<user-focus>` note: the previous reply's words and parts, how
long the eyes spent on it, which parts were read, skimmed, passed over,
on screen but not looked at, or never on screen, and an instruction to treat
that as the verdict on the reply and write the next one so it gets read.
The transcript shows the note folded under the message ("what you had read
of the reply above").

## Where the measures come from

- **The screen, every device** (`reading-focus.js`): once a second while the
  page is visible, each part of the reply (paragraph, list item, heading,
  table row, code block) adds the share of it inside the visible transcript.
  On its own it says "on screen", never "read", and the note says so.
  Viewport time is a fair proxy for attention at the level of page parts
  (Grusky et al. 2017, doi:10.1145/3025453.3025916).
- **The eyes, on a computer with the gaze tracker**: the page asks the
  tracker's dashboard on that computer (`http://127.0.0.1:8719/api/attention`,
  CORS for Chattering's own addresses only) for the lines of text the eyes
  rested on since the person's last message (two hours at most): the OCR
  text of each line and its probability-weighted seconds. Each line goes to
  the part whose text holds it (character trigrams, OCR's I/l/1 and O/0
  folded together); lines from other windows match nothing. The tracker
  resolves about three lines (gaze README, 12 November), so levels are per
  part, never per word. Raw gaze stays on that computer; the page keeps the
  result. When the tracker is unreachable, paused or saw no face, the note
  is the screen's only.

The tracker's `paused` is set by any gap of 3 s or more in the window
(another program borrowing the camera for a moment), so it does not drop the
eyes: they count when the tracker saw them well for 5 s or more and had its
logs loaded (`eyesUsable`). Chromium asks once, per site, before a page may
reach a program on this computer (Local Network Access); until allowed, the
note is the screen's only.

Checked 12 November on the Spark: Chromium 155, a page at Chattering's
address showing the reply Maxime had just read, the live tracker: 96 s of
eyes on it, 6 of 15 parts read, the rest skimmed or passed over (the
permission prompt itself switched off in that test browser: a headless
browser cannot answer it).

Levels, with a part's reading time at 0.24 s a word: read ≥ 45% of it,
skimmed ≥ 12%, eyes passed over > 0.15 s; otherwise "on screen, not looked
at" (≥ 1.5 s visible) or "never on screen".

## Why at the end of the message

Not in the system prompt: a system prompt that changes every turn undoes the
provider's prompt cache, so every reply would cost the whole conversation
again. At the end of the message the cache holds, and the note is the last
thing the model reads before answering. The cost: the note (about 250 words,
most of it the fixed instruction) stays in the conversation's history.

The server splits a trailing note off a user message when it reads the
conversation (`withFocusNotesApart`, server.js): titles, project memory,
search and copy see only what the person typed (`m.text`), the note rides
beside it (`m.focus`). The agent's own file keeps the message whole.

## Not yet

- Claude Code in its own program, and the first message of a new
  conversation: no note (the program's box is typed and checked on screen;
  a long note needs the tall-screen treatment its mode prefix has).
- Artifacts: what was read in an artifact beside the conversation.
- A chip before sending, to see and drop the note for one message.
- The note's levels are thresholds guessed from one person's reading; the
  gaze dashboard's reading tests could calibrate them.
