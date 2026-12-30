# 116 — Every step as it happens

Built 2026-12-27. Asked: "the live tool boxes and everything as live and as
transparent as possible so I fully understand anything that's going on at
any moment", after "particularly in Antigravity, it feels frozen, but it's
actually just producing something".

## What each harness can show while the model writes a step

Measured on lambda with the installed versions (Pi 1.10.0, Claude Code
2.1.351, Codex CLI 0.174.0, Antigravity 1.3.4, Muse Code 1.4.6).

| Harness | The call's arguments while the model writes them | Why |
|---|---|---|
| Pi | Yes, piece by piece (`toolcall_delta`) | Pi passes the provider's stream on. Google models through Pi send a call whole |
| Claude Code | Yes, piece by piece (`input_json_delta`, with `--include-partial-messages`) | |
| Antigravity | No: the whole call at once, then Chattering shows it before Antigravity runs it | Google's Code Assist server sends a function call only once complete. Asking for streamed arguments (`toolConfig.functionCallingConfig.streamFunctionCallArguments`, the only such field in the protocol the binary carries) was tried with modes AUTO and VALIDATED on Gemini Neon and Claude Sonnet: every call came back whole (a fourth probe made no call). One capture: thoughts until 79 s, then nothing but three keep-alive frames until a 93 KB call arrived whole at 270 s |
| Codex | No | The model's text does stream to Codex (640 `response.custom_tool_call_input.delta` frames over 11 s for a 60-line file), but `codex app-server` passes nothing on until the patch is applied. Its unfinished feature `apply_patch_streaming_events` does not help: Codex now writes edits inside a small script ("code mode"), which that feature does not cover |
| Muse | No | Its protocol streams only the answer, the reasoning and command output |

For the three that cannot, the silent wait now says so in plain words
(`writing next step · 31s · shown when complete · connection alive`, and a
sentence in the open live view) instead of looking stuck. Antigravity's
wire tap (design/115) also reports the request in flight and the server's
keep-alive frames, and shows the finished call the moment it arrives,
marked "ready to run", before Antigravity runs it.

Step states read the same everywhere: **writing…** (the model is writing
the call; its elapsed time counts from the first piece), **ready to run**
(complete, not started), **running…**.

## How a running answer reaches the screen

Before: every change (a token, a piece of arguments, a line of output) wrote
the whole answer to SQLite and sent the whole answer to every open screen,
up to 28 times a second. Measured: a 250 KB file written in 30 s sent 81 MB
to each screen. The 3,000 latest answers on lambda weigh 9 KB (median),
125 KB (90th percentile), 570 KB (99th), 4.2 MB (largest), so long turns
cost megabytes per second on a phone through the relay.

Now (`v2/brain/live-patch.js`, `applyLivePatch` in `v2/ui/state.js`):

- **Live patches** (`node_stream`, every 35 ms, never stored): only what
  changed. Appends carry the new characters and the old length; capped
  buffers (command output, sub-agent text) carry what scrolled in and how
  much scrolled out; anything else is set. Patches are numbered (`liveSeq`).
- **Durable snapshots** (SQLite and the numbered `node_updated` event): at
  least every second, about one per 100 KB of answer for big ones (at most
  every 5 s), and at once when exactness matters (an approval wait, a
  retry, the end).
- Every snapshot of a running answer carries the `liveSeq` it includes. The
  event bus remembers per screen the number it last delivered and does not
  send a durable snapshot that would only repeat it.
- A screen that joins, reconnects or opens the conversation gets the exact
  live state (`liveNodes` in the subscription, overlaid in the HTTP
  snapshot). A patch that does not fit (wrong number, wrong old length) is
  refused whole; the screen re-subscribes, then reloads if that fails twice.
- Screens announce `features.nodeStream`; one that does not (a tab opened
  before the update) keeps receiving durable snapshots.
- Pi and Claude send the arguments being written as pieces with their
  offset (`argsDelta`, `argsOffset`) instead of the whole text each time;
  the coordinator still accepts the whole text (`rawArgs`), as Antigravity's
  tap sends it.
- Screens draw at most once per frame, and not in a hidden tab.
- A run's first final report wins; a late second one changes nothing.

Same 30 s, 250 KB write: 0.96 MB to an updated screen, 2.9 MB to an older
one, hub CPU 2.4 s → 1 s.

## Trade-offs

- SQLite holds a running answer up to 1 s behind (5 s for the largest). A
  normal shutdown stores every running answer first
  (`notebook.persistLiveNodes()`); only a hard crash can lose that last
  second or five of the stored copy, and the harness's own session file is
  what a continuation uses. Readers of SQLite during a run (another agent's
  `delegate_read`, the trace view) see that slightly older copy; screens
  never do.
- Silence before a run counts as stalled: 4 minutes as before, but up to
  15 minutes while the provider's stream keeps sending keep-alive frames
  (a model writing a very large call through Antigravity).
- A tab that has not reloaded since the update sees a running answer
  change about once a second until it reloads.
- The arguments of a finished call reach the screen twice: as the pieces
  the model wrote, then as the parsed arguments when the call starts.
- Codex could show its edits as they are written only by reading its
  network traffic (as Chattering does for Antigravity). Not built: it means
  intercepting a second vendor's encrypted traffic for one view.
