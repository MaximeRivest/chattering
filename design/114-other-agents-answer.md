# 114 — Other agents answer beside Pi's models

Built 2026-11-19. Asked: "the same question to Astra (ChatGPT plan), Fable
(a Claude plan, personal or work), Google's best through Bigspin without a
key, Antigravity on my plan or Bigspin's, and Muse on my Meta plan".

## What there was

Asking several models at once existed only among Pi's models (design/66,
`startFanOut`). Antigravity CLI and Muse Code were read here and run in
their own interactive program, one conversation at a time (design/87, 91):
they could not be one of several answerers. Google through Bigspin had no
route at all: its organisation forbids API keys.

## What was found

Both programs answer one question without their screen and report as
lines of JSON (recorded with `agy` 1.3.4 and Muse Code 1.4.6):

| | Antigravity | Muse Code |
|---|---|---|
| start | `agy -p= --input-format stream-json --output-format stream-json --dangerously-skip-permissions [--model M]` | `muse exec --json --yolo [--model M] [--reasoning-effort E] [--image F]… --prompt-file F` |
| the question | on stdin: `{"event":"user","message":{"role":"user","content":[{"type":"text","text":…}]}}` (text blocks only) | a file |
| what comes back | `init`, `step_update` (text deltas; tools with parameters, output, errors), `result` (response, usage, `denied_actions`) | an event log: `run.output.delta`, `task.lifecycle.*` (tools by task), `tool.result`, `run.terminal.*` |
| models | `agy models` (id, tab, name): live, it changed during the day this was built | its catalogue file (`model-catalog/*.json`); it does **not** refuse an unknown name |
| not signed in | prints an address and takes a code typed back, **only when its input is a terminal** (60 s) | `muse login` (a code approved in the browser) |

Things that cost time: `-p` followed by another flag takes that flag as the
prompt (hence `-p=`); without `--dangerously-skip-permissions` one refused
tool ends the whole answer empty; given a pipe for input Antigravity will
not sign in at all ("run `agy`"), so sign-ins run under `script(1)`.

## How an answer is made

- **A provider in the model menu.** `agy`, `muse`, and `agy-NAME` for
  another Antigravity sign-in (`harness/guests.js`). `/api/models` adds
  their rows (`guest: 'agy'`) and `guests: [{ provider, name, group, email,
  wall }]`. Muse Code's reasoning level rides in the model's name
  (`muse-wonder-1.0:max`), as it already does in Antigravity's names.
- **On a copy, folded home.** A guest answers on a copy of the conversation
  (the copies Pi's parallel answers use), then the copy folds home with the
  existing merge (`fanoutmerge.js`): one question, each answer a branch.
  One guest alone is a parallel question of one. The conversation's own
  file is never written while a guest works.
- **What it is given.** The prompt mode, the conversation so far as text
  (`handoff.js turnsOf`, 120k characters at most, newest kept), attached
  context, pictures (Muse Code takes them; Antigravity gets them as files
  to open: its headless input is text only), then the question.
- **What is kept.** In the copy: who asked, the question, one assistant
  entry with the answer's words (and visible reasoning). On that entry,
  `chatteringGuest`: agent, sign-in, access, what it did as short notes
  (read from the agent's own record with the existing readers), its token
  numbers, where its own record is. The reader shows the notes as the
  answer's steps; Pi never reads them. Pi's own `usage` on the entry is
  zero (as for carried-over history): Pi sizes its context from it.
- **Its own record** (an Antigravity conversation, a Muse Code session)
  stays in its files, out of Chattering's lists from its first indexing
  (`guestExpected`, then `hiddenFanout` + `guestOf`).
- **As the person.** Started and read by the person's actor
  (`person-ops.js` `guest.*`, `harness/guest-host.js`): the hub for its own
  account, a person's host for theirs. A run is three plain calls: start,
  read the lines since, stop. `harness/guest-runs.js` is the glue to jobs,
  live cards, stop, and folding home; it touches no disk and no program.

## Look only, or full access

Nobody is at the agent's screen, so it cannot ask. Per pick, in the model
menu:

- **look only** (default): the program runs inside bubblewrap with the whole
  computer read-only, its own folders writable (its sign-in renews, its
  record is written), a private `/tmp`, its own process space, no reach to
  the session's D-Bus or systemd. It reads and runs commands; the kernel
  refuses every write ("read-only file system", which both agents report
  plainly). Checked with the real programs. Not a wall against the network.
- **full access**: no wall, never asks. As Pi's models run.

Where there is no bubblewrap (macOS, Windows) look-only is refused with the
reason, and only full access can be chosen.

## Sign-ins (settings → AI accounts)

- **Other agents.** Who is signed in, how many models; sign in (the
  program's own address as a link, its code typed back), sign out.
  Another Antigravity sign-in is a folder (`~/.gemini-accounts/NAME`)
  shown to the program in place of `~/.gemini/antigravity-cli` for one run
  (a bind mount); it answers from the menu, not in Antigravity's screen.
- **Google Cloud, without a key** (`google-cloud-host.js`). `gcloud auth
  application-default login`, in a folder of Chattering's own (the
  computer's everyday Google sign-in is untouched), then project, place
  and, optionally, a service account to act as. Pi's own `google-vertex`
  sign-in is answered with the file, the project and the place
  (`ai-accounts-worker.js vertex`); the Gemini models the project offers
  and Pi's release does not list are added to Pi's models file.
  Refused: a service-account key file (a long-lived secret).
  This is the workstation's counterpart of Quiver's setup (bigspin
  2026-11-13: Amazon identity → Google, for servers): a person signs in.

## Google's lanes for Gemini 4 (2026-11-19, later)

Bigspin's project was refused Gemini 4 ("Resource exhausted", 429) while
the same calls on a personal project answered. Found in the console: the
billing account was a free trial ("Free Trial Welcome credit no longer
applies to Gemini platform usage"), the project at **Tier 0**. Google's
Standard pay-as-you-go serves an organisation first only up to a usage tier
set by its 30-day spend on Google's AI (Tier 1 from $10: 500k tokens a
minute for Neon, Argon, Carbon; 2M for Hydrogen and Flash); below it,
Gemini 4 is served only when Google has room. Upgrading to a paid account
(done, company card) removed the trial notice, not the refusals.

Google's **priority lane** (two request headers, 1.8 times the price) is
documented as served at once up to 10M tokens a minute. Built as a switch
on the Google Cloud connection (`setVertexLane`: headers and Google's
prices on the Gemini 4 entries, Chattering's own and overrides of Pi's),
**off by default**: on the new paid account it was refused like standard
(Neon 8 of 8, Argon 3 of 4, with Pi's request checked to carry both
headers), so the surcharge bought nothing then. Prices are written in
`ai-accounts.js` (read 2026-11-19); Argon and Carbon at their December
prices.

## Pi 1.5.2 (from 1.0.0)

Gemini 4 takes a thinking level, not a token budget (Pi 1.3.0 fixed Argon;
1.5.2 matches every `gemini-4+` name), so Gemini 4 models are listed with
reasoning and the low/medium/high levels again. Checked before switching:
Chattering's suite on 1.5.2 (no new failure; one test held Pi's default
OpenAI model by name and now asks Pi), the owner's extensions load (both
Claude subscriptions listed), a tool call answered through both Claude
plans, ChatGPT and Google. Pi stopped publishing its lock file in 1.0.1:
the machines repository's `pkgs/pi-coding-agent/update.sh` resolves one.
The terminal `pi` reads the same `models.json`: until it is 1.5.2 too,
it fails on Gemini 4 models listed with reasoning.

## Also fixed

- "Say hello" said a model of an extension's provider (Claude Code's
  subscriptions) did not exist: only Pi with its extensions knows it; the
  helper now asks Pi itself.
- A conversation made while the start-up scan runs was dropped at its end,
  and a copy's marks were lost when a second reading of the new file ended
  after the mark: a parallel answer asked in the first seconds after a
  start stayed in the lists and never folded home (`fullScan`, `indexFile`).

## Not done, said

- A merge and Chattering's own messages are written by one of Pi's models.
- The frog thinks with Pi's models only.
- Each Antigravity answer leaves a conversation in Antigravity's own
  history (it has no flag to keep none).
- Another Antigravity sign-in needs Linux with bubblewrap.
- Google Cloud is the owner's (this computer's Pi); a person on their own
  account has the other agents on their own sign-ins, through their host:
  written for it, not run as a second account.
- Muse Code's plan limits are not read.
- Codex and Claude Code themselves as answerers (their models already
  answer inside Pi, on the same plans).

## Tests

`test/guests.test.js` (the real programs' recorded lines, the wall's
arguments, an answer folding home), `test/guest-answers-api.test.js` (the
real server: three answerers, one alone, failure, stop, not signed in,
look-only kept by the kernel), `test/guest-answers-app.test.js` (the page:
the menu, three answers side by side; signing in with a code; Google Cloud
connected with no key). Stand-ins: `test/fixtures/fake-guest.js`.
