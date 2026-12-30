# 119 — Spaces & Quiet Chrome: Pure Sidebar, Wide Space Strip, Collapsible Dock

*2026-12-28. Supersedes the ad-hoc icon row in `.side-project-row` and the 7-tab `#phoneBar` bloat introduced as Reading (`design/111`), Meetings (`design/117`), Signals & Systems (`design/118`), and the Artifacts Gallery were appended to `design/51`'s three-control sidebar header.*

## Why

`design/51` sized `.side-project-row` (272 px inner width) for three items: machine, Gantt, and project. Appending four more unlabeled icons (`📖`, `🎙`, `⚡`, `◧`) caused five compounding failures:

1. **Crushed orientation:** `#railMachine` collapsed to `l..` and `#sideProject` collapsed to an empty `[ ▾]` rectangle, making `+ new here` underneath ambiguous.
2. **Icon collisions & duplication:** Meetings (`#sideMeetings`) used the exact same microphone icon as Voice Commands (`#voiceOnButton` in `#sideFootSlot`); Artifacts Gallery (`◧`) appeared three times (left sidebar, v2 conversation header, and Beside).
3. **Orphaned & unreachable workspaces:** AI Programs lived inside the right-hand Files panel, Compute Graph Studio was buried inside a conversation's `⋯` menu, Search (`/`) had no clickable trigger, and neither Compact Rail (`54px`) nor e-ink top-bar mode could reach Reading, Meetings, Systems, or Gallery.
4. **Phone bar regression:** `#phoneBar` grew from `design/58`'s 5 thumb-sized tabs to 7 cramped tabs while still omitting Feed/Systems and Gallery.
5. **No scaling rule:** Adding any future Space horizontally inside a 288 px sidebar would immediately break the header again.

## Architecture

### 1. Pure Sidebar Top (2 quiet rows, zero crushing at 288 px or 216 px)
- **Row 1 (`.side-project-row`):** `Home` (`#sideHome`, collapses to icon in Slim 216 px) + full legible Project pill (`#sideProject` / `#sideProjectMore`) + clickable Search & Jump (`#sideSearch`, `/`).
- **Row 2 (`.side-row`):** `‹ ›` back/forward, tucked `+ new here ▾`, spacer, `✎` new note, `☰` arrange.
- **Footer (`.side-foot`):** `[Avatar]` + `#railMachine` (`● lambda ▾`, full hostname legible, upward-opening `#machinePop`) + Voice Commands (`🎙`, now the *only* microphone icon in the sidebar) + width/fold controls.

### 2. Wide Space Strip (`#spaceStrip` atop `<main>`)
- Shown **only** on Home and Space pages (`home`, `systems`, `meetings`, `reading`, `artifacts`, `programs`); **hidden** on conversations, drafts, files, diffs, project overviews, settings, and Zen mode — zero clutter while thinking or reading.
- Full-word tabs across the wide canvas: **Gantt · Feed · Meetings · Reading · Gallery · Automations** with live badges (`● Rec` when actively recording, unread signal count, reading to-read count, active systems count).
- Desktop height (`52px`, `padding-top: 12px`) aligns tabs on the exact 31 px optical baseline of floating `#sideUnfold` and `#filesToggle`, while respecting `--corner-l` (including `.voice-corner`) and `--corner-r` so corners never overlap any tab or Space header.
- Phone returns to `design/58`'s **5 thumb-sized tabs** (`Agents · Home · New · Files · You`); tapping **Home** surfaces the scrollable Space Strip so every Space is reachable on phones and Compact 54 px Rail too.

### 3. Collapsible `Spaces` Dock (in `#agentsLegacy`)
- Folded by default (`agentSecState.spacesOpen`, remembered per device) under `Open files` and `Other processes`: 1 quiet line showing live pills (`● Rec`, unread count) only when active.
- Expand once on big desktop monitors or e-ink tablets for permanent labeled 1-click rows with distinct non-colliding icons (waveform icon for Meetings instead of microphone).
- Because `#agentsPop` is shared with the Phone `Agents` sheet and Compact Rail overlay drawer, `Spaces` works everywhere with zero duplicate DOM.

### 4. Unified Jump & Search Palette (`/` · `#sideSearch` · `#compactRailSearch`)
- Opening `/` empty immediately lists keyboard-navigable **Spaces**, **Projects**, **Open conversations**, **Frog**, and **Usage & Cost**; typing filters Spaces and Projects in 0 ms while running full FTS5 + semantic search right below.

### 5. Feed vs. Automations & Project Deep-Dive
- **Feed** (`#systems=signals`) is a first-class top-level Space for incoming context (Gmail, Slack, GitHub, X, Android, web, meetings, reading).
- **Automations** (`#systems`, `#systems=sources`, `#programs`, `#systems=graphs`) unifies persistent Systems, Connectors/Sources, FunctAI AI Programs, and Compute Graph runs (`/api/v2/graphs/runs` → direct Studio launch via `#v2=<id>&studio=cg&run=<id>`).
- **Project Overview** adds a quiet deep-dive strip (`#pDeepDive`: `Files · Artifacts · Reading · Meetings · Feed · Automations`) with live per-project counts and pre-filtered links (`#reading&project=<p>`, `#meetings&project=<p>`, `#systems=signals&project=<p>`, `#systems&project=<p>`).

## Trade-offs, stated explicitly

- **2 clicks vs. 1 click when `Spaces` dock is folded:** Jumping from inside a conversation to Reading or Meetings by mouse takes 2 clicks (`Home` → Space Strip tab, or `🔍` → click) unless the user expands `Spaces` once (per-device remembered) or uses keyboard shortcuts (`⇧R`, `⇧M`, `⇧Y`, `⇧A`, `/`).
- **52 px Space Strip atop Home & Spaces:** Costs 52 px of vertical height on Gantt, Feed, Meetings, Reading, Gallery, and Automations in exchange for full-word, glanceable, infinitely cleaner cross-Space navigation across desktop, Fold, phone, and e-ink. Conversations, editors, and reviews pay 0 px.
- **Machine switcher in footer (`[Avatar] ● lambda ▾`):** Moves active-host visibility from top-left to bottom-left beside identity so both hostname and project name always render in full without truncation.
