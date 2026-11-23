# 115 — Antigravity at work, as it happens

Built 2026-11-20. Asked: "what information do we have from agy to improve
the streaming view?", then "do all 7", then "make sure we have the best
support and experience for using agy in Chattering".

## What there was

An Antigravity conversation runs in its own program (design/91). While it
worked, the page showed the raw bottom of its screen and, as each step
finished and its database was re-read, the finished steps. No thinking, no
command output until a step was done, no model name (design/87: "its model
name is not shown"), and a context size that left out what the provider had
cached (a 197,000-token conversation read as 4,000).

## What Antigravity gives (measured, agy 1.3.4)

| Source | Holds | When |
|---|---|---|
| Its database (`conversations/<id>.db`, table `steps`) | A step while it is being written: status 8 generating (the thinking and the answer so far), 2 running (the command, its output so far), 9 waiting (for the person's yes or no), 3 done. The names are the binary's (`CORTEX_STEP_STATUS_*`) | Rows updated every 2 to 3 seconds |
| Each tool call's arguments | `toolSummary`: Antigravity's own one line for a command ("Fit the 3D eye model") | With the step |
| `brain/<id>/.system_generated/logs/media/` | The pictures a step looked at: `step_<idx>_media_<n>.png` | When the step is done |
| `…/logs/transcript_full.jsonl` | One plain line per finished step (not used: the database has the same, earlier) | When the step is done |
| Its hooks (`~/.gemini/config/hooks.json`, documented in the program) | `modelName` (the real id, "gemini-4-neon-xhigh"), `invocationNum`, `initialNumSteps`, and at `Stop` a `terminationReason` | At that moment |
| Per-step usage (`metadata.model_usage`) | input, output, cache-read tokens. `input` leaves out the cached part | With the step |

Not word by word: in its own program the words come in chunks, every 2 to 3
seconds. (Its screenless mode streams deltas; design/114 uses that.)

## What was built

- **The step in progress** (`agy-transcript.js liveStep`): the newest rows
  only, whatever the conversation's length. Read as the account that keeps
  the conversation (person-ops `agent.live`), about once a second while the
  program works or asks (`agyLiveFollow`, driven by the program's own state,
  and from the moment a new conversation gets its name), once more when it
  stops, never when idle. Sent to the page as `agent-live`; a page opened
  mid-run gets it with the conversation (`liveTerminal.agent`).
- **The block under the conversation** (`live-terminal-ui.js`, `#ltLive`):
  "Thinking" / "Writing its answer" with the words so far, "Running: <its
  summary>" with the command and its output so far, "Waiting for your
  answer: <its summary>" above Antigravity's own choices, "Working" between
  steps, "Stopped: <why>" when a turn ended for a reason worth saying; with
  which model call this is, the model, and the context the last call had.
  It replaces the raw screen lines whenever it has words. On a calm screen
  (e-ink): the line only. Idle: the model and context size stay in the
  strip's caption.
- **Four hooks** (`agy-live-hook.js`, group `chattering-live`:
  SessionStart, PreInvocation, PostInvocation, Stop), inert unless
  Chattering started the program (`CHATTERING_AGY_LIVE`); they keep one small
  file per conversation (the model, the call, why the turn ended, which
  model wrote from which step on). From it: the model's name on each answer
  (a "model →" bar where it changes) and on the conversation.
- **Finished steps**: Antigravity's summary leads the step's line; the
  pictures a step looked at are shown with its result (`agy-media.js`, read
  through person-ops); the context size counts the cached part.
- **The question card** keeps Antigravity's own question and options (read
  from its screen, answered there, so "always allow…" stays its own rule);
  the block above it says which step is waiting, in Antigravity's words.

## Pictures into its own program (2026-11-20, later)

Asked: "I don't think I was able to paste an image in". Pasted words went
in; a pasted picture was dropped without a word (the strip read only the
clipboard's text). Antigravity takes a picture with its own paste key
(ctrl+v), which asks the *system* clipboard: `wl-paste --list-types` then
`wl-paste --type image/png` on a Wayland desktop, `xclip -selection
clipboard -t TARGETS -o` then `… -t image/png -o` anywhere else (recorded,
agy 1.3.4). The person's clipboard is on the device they hold.

- **How it goes in.** A program Chattering starts has
  `harness/terminal/clipboard/` first on its PATH: `wl-paste` and `xclip`
  there (`clip.sh`) answer from a file Chattering wrote
  (`CHATTERING_PASTE_FILE`, the picture's type beside it) and otherwise hand
  over to the system's own tool with the same arguments. Chattering writes
  the picture (as the account the program runs as: person-ops
  `agent.paste`), presses the program's paste key (profile
  `keys.pastePicture`), and waits until the program took it (the file is
  given once, then gone). The program shows "1 media attached (clipboard,
  …)", the same as a picture pasted in its own terminal, and sends it with
  the next message.
- **Where.** Pasted into the strip's box (keyboard or touch), dropped on the
  strip, or attached on the new-conversation page (it goes in before the
  first message). Words pasted go in as words. A program that takes no
  picture (Claude Code, Codex and Muse Code in their own program) says so,
  where it dropped it in silence.
- **Shown after.** Its database keeps a pasted picture in another field than
  a typed-in one (`user_input` 9: type, bytes, "clipboard", the file it
  kept); the reader reads both, so the picture shows on the message.
- **Refused, in words:** a file that is not PNG, JPEG, GIF or WebP; over
  15 MB; while a question or a panel is on its screen (the key would mean
  something else); a program started before this (its PATH has no stand-in).
- **Checked** with the real program: pasted into an open conversation, and
  on a new conversation's first message; both times it answered "Red" for a
  red picture. `test/agy-own-program-app.test.js` covers the whole flow with
  a stand-in that keeps a real-shaped database and reads the clipboard tools
  as Antigravity does.

## Never a hook before a tool

`PreToolUse` sits in the path of every tool, and an answer without a
decision (`{}`) makes Antigravity **refuse the tool** ("tool call denied by
pre-tool hook"), in its own program and without its screen alike. A first
version registered it to learn the tool a moment early; a test server wrote
that group into the real `hooks.json` (the file is read live by running
programs), and for eight minutes every tool of a running conversation was
refused. It is not registered, the hook program does nothing for it, a test
holds that, and the tool with its summary comes from the database a moment
later. A hook-made approval card was dropped for the same reason: the hook
cannot know whether Antigravity would have asked (its allow rules), so it
would ask for everything or decide in its place.

Tests that start a real Antigravity must show it a private copy of
`~/.gemini/config` (a bind mount for that one process), never write the
real one.

## Found on the way

- **A message taken for a question.** Antigravity echoes a message as
  `> first line` / `  second line`, which looks like a marked option and its
  sibling. With the real question close under it, that question's last
  option ("4. No, cancel") passed for the message's "how to answer", and the
  message's lines were offered as buttons. The reader's search for "how to
  answer" now stops at another list and at an answer or step of the
  conversation, and matches whole words ("esc" in "describe" is text); the
  question's text no longer drags the echoed message along
  (`terminal/reader.js`, general rules).
- **"The program has ended", again and again.** A program closed from
  outside Chattering left the page connected to it: every message came back.
  The page now lets that connection go and the next message starts the
  program again from the conversation's file (`over()`).
- **A new conversation's first seconds** had no live view (it has no name
  until its file exists): the view starts when it gets one.

## Not done, said

- Someone on their own computer account gets the live block (their database
  is read as them) but not the hooks: no model name, call number or stop
  reason for them yet.
- The model's context window is not known (Antigravity does not say it):
  the size is shown in tokens, not as a share.
- A step's line diffs (`render_info`) and the `permissions` column are not
  decoded; its "remote control" mode was not examined.
- Muse Code has no such view.
- The once-a-second follower in the server is checked with the real
  program, not by an automated test (the reader, the hook, the composed
  view and the page are).

## Tests

`test/agy-live.test.js` (a database built in the real shapes: the step in
progress, the waiting state, tokens, pictures, the hook and its inert
forms), `test/agy-live-app.test.js` (the page: summaries, a picture, every
state of the block, a program closed from outside), cases in
`test/terminal-reader.test.js`. With the real program: a new conversation
through the page, its permission question answered, three model calls
(2026-11-20).
