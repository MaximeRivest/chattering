# 132 · Multiplayer Conversations, Conversation Watch / Subscribe & Scoped Customer Project Portal

**Status:** Implemented (Wave 1 · R2)
**Builds on:** [design/46](46-users-and-multiplayer.md) (Users, presence & multiplayer), [design/53](53-the-guest-wall.md) (Guest sandbox & project isolation), [design/67](67-artifacts.md) (Artifacts & visual gallery), [design/69](69-exits.md) (Closed-by-default HTTP & SSE policy), [design/100](100-push-notifications.md) (Push & desktop notifications), [design/106](106-actors-and-the-unprivileged-hub.md) (Hub-own records vs per-person actors), [design/119](119-spaces-and-quiet-chrome.md) (Quiet chrome).

---

## 1. Problem & Strategic Goal

Chattering already supports multiple people on one Hub, shared live editing, per-person presence, project access rules, and sandboxed guest invites. Yet three practical gaps remain when a team collaborates with AI — and especially when a team invites an external customer into a shared project:

1. **No silent "Watch / Subscribe" workflow.** Today, completion notifications (`push-notify.js` + `agent-read`) target the person who asked the turn (or people who already opened/wrote in the thread). A teammate, PM, or invited customer who wants to follow an active conversation without interrupting it has no way to subscribe to AI replies and newly created artifacts.
2. **Multiplayer conversation ambiguity.** In a shared AI conversation, participants need to see at a glance *who* sent each user message — without adding visual clutter to solo conversations — and need an unmistakable distinction between **Continue here (shared)** (appending to the shared timeline everyone watches) and **Fork into my own branch** (duplicating the thread through the current point into a separate branch).
3. **External guests land in household chrome.** When an invited customer (`scope === 'guest'`) claims an invite link, they previously landed in the full workspace shell (Gantt, Spaces strip, internal sidebar, settings controls) with member-only sections failing or cluttering their view. External customers need a calm, welcoming, zero-clutter **Project Portal** scoped strictly to their granted project(s), showing **Conversations** (with inline Watch toggles and "+ New conversation" only when `canAct` is granted) and **Artifacts** (shared visual gallery of what the project made), working seamlessly across **Light**, **Dark**, and **Binary E-Ink** themes.

---

## 2. Per-Person Watch / Subscribe Architecture (`conversation-watch.js`)

### 2.1 Storage & Disk-Ratchet Invariants (`design/106`)

Watches are hub-owned coordination metadata — never user workspace files — stored at `DATA_DIR/conversation-watches.json` with mode `0o600`, written atomically via temp file + `platform.renameSyncRetry`. Every `fs` touch in `conversation-watch.js` is explicitly annotated with `// hub-own: …` so `test/disk-ratchet.test.js` never regresses.

```json
{
  "v": 1,
  "watches": {
    "u_alice": {
      "v2:conv_01ab": {
        "notifyOnReply": true,
        "notifyOnArtifact": true,
        "watchedAt": 1735580000000,
        "lastSeenAt": 1735580000000
      }
    }
  },
  "activity": {
    "v2:conv_01ab": {
      "at": 1735580120000,
      "kind": "reply",
      "authorId": "u_bob",
      "summary": "Shipped the pricing breakdown…"
    }
  }
}
```

### 2.2 Core Operations

`conversation-watch.js` exposes `createWatchStore({ filePath, now })` and `ConversationWatchStore`:

- `watch(userId, convId, { notifyOnReply = true, notifyOnArtifact = true } = {})`: idempotently creates or updates the user's watch entry, preserving `watchedAt`/`lastSeenAt` when updating preferences on an existing watch.
- `unwatch(userId, convId)`: removes the watch entry and prunes empty user buckets.
- `isWatching(userId, convId)` / `getWatch(userId, convId)`: checks active subscription and returns preferences + timestamps.
- `listWatched(userId)`: returns all watched conversations for `userId` with latest recorded activity and unread state (`lastActivityAt > Math.max(watchedAt, lastSeenAt)`).
- `watchersOf(convId, { kind } = {})`: returns watchers subscribed to `convId`, optionally filtered by `kind === 'reply'` (`notifyOnReply`) or `kind === 'artifact'` (`notifyOnArtifact`).
- `watcherCount(convId)`: raw watcher count (filtered at API boundaries to active, authorized users).
- `markSeen(userId, convId, at)`: advances `lastSeenAt` when the watcher opens/reads the conversation (`POST /api/agent-read` or explicit `PUT …/watch { markSeen: true }`).
- `recordActivity(convId, { kind, at, authorId, summary })`: records latest watchable activity for unread computation.
- Lifecycle hygiene: `rewriteUser(fromId, toId)` on roster merges, `removeUser(userId)` on user removal, and `removeConversation(convId)` on conversation deletion.

---

## 3. Authorization & Strict Isolation Matrix (`policy.js` + `access.js`)

Every watch and portal exit obeys Chattering's closed-by-default rules (`design/69`):

| Surface | Policy Level (`ROUTES`) | Own-Account (`ACCOUNT_ROUTES`) | Object Authorization |
|---|---|---|---|
| `GET /api/v2/conversations/:id/watch` | `guest` (via `/api/v2/*`) | `theirs` | `assertCanSee(identity, convId)` — `404` if missing, `403` if caller cannot view conversation; read-only guests with `see` access succeed. |
| `PUT /api/v2/conversations/:id/watch` | `guest` (via `/api/v2/*`) | `theirs` | `assertCanSee(identity, convId)` BEFORE `assertCanAct` — anyone permitted to read `:id` may watch/unwatch it; out-of-scope guests and excluded household members receive `403`. |
| `GET /api/watches` | `guest` | `index` | If `?project=` is specified and `!projectVisible(identity, project)`, returns `403`. Every returned watch item is re-checked against `canUserSeeWatchTarget(identity, key)` so revoked conversations vanish immediately. |
| `GET /api/artifacts/gallery` | `guest` | `theirs` | If `?project=` is specified and `!projectVisible(identity, project)`, returns `403`. Every item passes `canSeeArtifactRow(identity, row)`. |
| `POST /api/v2/conversations` | `guest` (via `/api/v2/*`) | `theirs` | Hardened so guests (and project-scoped creates without `cwd`) MUST hold `act` right on the target project (`403` for read-only or out-of-scope guests). |
| SSE `watch-activity` | `EVENTS['watch-activity']` | n/a | Two independent gates: (1) dispatched via `broadcastToPerson(watcherId, ev)` ONLY after delivery-time `canUserSeeWatchTarget(identity, key)` re-verification; (2) `policy.eventView` checks `!!ev.key && can.key(ev.key) && (!ev.project || can.project(ev.project))`. |

### Defense-in-Depth Hardening

1. **Delivery-time re-check:** Watching a conversation never caches authorization. If a conversation's access rule is tightened to `listed` or a guest is removed/disabled, `notifyWatchersOfActivity` skips them and `GET /api/watches` omits the conversation.
2. **Pre-index v2 SSE visibility:** `receiverFor(identity).key(k)` and `pushing().canSee(userId, key)` check `v2Bridge.canSeeConversation(identity, conv)` directly for `v2:*` keys even before a conversation has been indexed into `index[key]`, preventing both false denials for guests on newly created threads and false leaks for hidden v2 threads.
3. **Self-suppression:** The user who authored a turn or declared an artifact (`authorCanonical === watcherCanonical`) never receives a `watch-activity` ping for their own action.
4. **No raw host-path leaks:** `watch-activity` payloads for guest watchers carry artifact titles, kinds, and filenames without exposing raw host home paths.

---

## 4. Live Notification Routing (SSE + Push + Desktop)

```
AI turn completes (v2 handleV2RunStateChange / classic broadcastRunFinal / live reply)
   OR new artifact created (POST /api/artifacts/declare / new v2 transcript artifact)
         │
         ▼
notifyWatchersOfActivity(convKey, { kind, authorId, title, summary, artifact, at })
         │
         ├─► watchStore.recordActivity(convKey, …)   (updates unread-since-watch state)
         ├─► resolve watchersOf(convKey, { kind })
         ├─► filter out: authorId, disabled users, !canUserSeeWatchTarget(who, convKey)
         │
         ├─► for each authorized watcher uid:
         │     broadcastToPerson(uid, { type: 'watch-activity', key, convId, kind, … })
         │        └─► policy.eventView(ev, receiverFor(identity))
         │
         └─► pushing().notifier.notify('watch', { key, to: authorizedWatcherIds, … })
               ├─► dedicated pending slot `watch:${key}` (never collides with author's `reply` slot)
               ├─► bypasses agent-read `listed` filter (silent watchers who never spoke still get pinged)
               ├─► respects HereBook (suppresses if watcher is actively looking at this conversation)
               ├─► delivers Web Push + linked desktop helper popups (`desktopNotifyPush`)
               └─► re-checks `canSee(userId, key)` inside `deliver()`
```

Artifact notifications are deduplicated across `(convKey, artifactIdentity)` over a short window so an agent calling `POST /api/artifacts/declare` followed by turn completion emits a single clean notification rather than two.

---

## 5. Multiplayer Attribution & Continue vs. Fork UX

1. **Durable per-turn authorship:** `AgentCoordinator.sendMessage` stores `author: 'user:<userId>'` on every user node and maintains deduplicated `conversation.meta.participants` in SQLite. On read (`GET /api/v2/conversations/:id`), `v1-bridge.js` resolves each participant and node author against the live roster (honoring merged user aliases, never exposing credentials or private base64 blobs) to attach `participants` and per-node `authorUser: { id, name, glyph, color, scope, avatar }`.
2. **Quiet single-player default, crisp multiplayer pills:** In `v2/ui/timeline.js`, author pills (avatar/initials bubble + author name + subtle `guest` tag when applicable) render **only** when the conversation has `> 1` distinct human participant. Solo conversations remain completely uncluttered.
3. **Header Watch toggle (`v2/ui/app.js`):** A quiet **Watch / Watching** pill sits in the v2 conversation header (and in the `⋯` menu), showing a subtle watcher count when `> 1` person is watching and updating state via `GET`/`PUT /api/v2/conversations/:id/watch`.
4. **Crystal-clear Continue vs. Fork (`v2/ui/composer.js`):** When a writable conversation involves other people (`> 1` human participant, started by someone else, or another person currently present), a compact single-line bar sits directly above the composer showing **Continue here (shared)** alongside an explicit **⤔ Fork into my own branch** button. Read-only conversations clarify whether the viewer can **⤔ Fork into my own branch** (members on another OS account) or are read-only watchers (read-only guests, where the Fork button is hidden cleanly).

---

## 6. Scoped Customer / Guest Project Portal (`guest-portal-ui.js`, `guest-portal.css`)

When an external customer (`scope === 'guest'` or `role === 'guest'`) claims an invite via `POST /invite/claim`, the server redirects them straight to `/#portal=<projectName>`. Visiting `/` or `#project=<name>` as a guest also routes cleanly into the Portal.

- **Zero-clutter chrome isolation:** `body.guest-portal-mode` hides internal household/admin chrome (`#side`, `#compactNavRail`, `#spaceStrip`, `#rightFiles`, `#filesToggle`, `#phoneBar`, `#left`, `#machineBtn`, `#activeBtn`, `#settingsBtn`, and internal v2 developer menus like Compute Graphs, Trace Inspector, Live Terminal, Move Project, and Machine Sharing).
- **Welcoming Portal Header:** Displays the shared project title, access badge (`Collaborator` vs `Read only`), a project switcher strictly limited to granted projects (if >1), guest avatar/name chip, quick **Light / Dark / E-Ink** theme toggle, and a primary **+ New conversation** button shown **only** when `canAct` is true.
- **Two Focused Tabs:**
  - **Conversations:** Project conversations with live unread-since-watch badges, participant bubbles (when >1), and inline **Watch / Watching** toggles. Clicking any conversation opens the clean v2 thread with a slim `← Back to <Project>` portal breadcrumb bar.
  - **Artifacts:** Shared visual gallery of what the project made (`GET /api/artifacts/gallery?project=<project>`), with kind filters and safe preview/open actions.
- **Light, Dark & Binary E-Ink parity:** Built entirely on `design/tokens.css` variables with explicit `:root[data-theme-mode="binary"]` / `[data-theme="eink"]` overrides (crisp `1px solid var(--text)` borders, high-contrast solid active states, zero shadows, zero animations).

---

## 7. Explicit Trade-Offs

1. **JSON file (`DATA_DIR/conversation-watches.json`) vs SQLite table:** Chosen for parity with `users.json` and `access.json`, immediate human inspectability, zero SQLite migration coupling across v1/v2 tests, and atomic `0600` writes. At tens of thousands of concurrent users a SQLite table would scale better; for self-hosted teams (dozens to hundreds of users), atomic JSON is faster, simpler, and trivial to back up.
2. **Watcher count without leaking watcher identities:** `GET /api/v2/conversations/:id/watch` returns `watcherCount` (an integer of currently authorized watchers) rather than enumerating watcher user records, preventing guests from probing which internal household members are quietly watching a shared thread.
3. **Client-side chrome hiding backed by server-side RBAC:** `body.guest-portal-mode` delivers a zero-clutter portal UX, while every security boundary remains strictly enforced server-side in `policy.js`, `access.js`, `v1-bridge.js`, and `server.js`.
