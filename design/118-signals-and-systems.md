# 118 — Signals & Autonomous Persistent Systems

*2026-12-28. Unified per-person context & event ledger (Signals) + promptable autonomous persistent workflows (Systems), spanning GitHub, Email (private + work), Slack (private + work), Android & Desktop notifications, General Web Watchers (Prolific, Shopify, any web app via `agent-browser` CDP + browser extension), Schedules, Local Checks, Webhooks, and existing Chattering Meetings & Reading.*

## The job

> Connect the daily apps and websites we actually live in (work and leisure) *once* into a private, searchable, project-classified personal context stream — and let Maxime and Lilly spin up autonomous persistent systems on top of that stream from a single high-level prompt, with full progressive drill-down down to exact filters, scripts, models, files on disk, and live v2 conversations.

Directly implements the architecture sketched in `documents/notes/2026-12-27-1616.ink.svg`:

```
Emails · Slack · Text messages · Online content · Phone/Video/In-person calls
Voice recordings · Text prompts · GitHub · Phone/Desktop alerts · Arbitrary Web Apps
        │
        ▼
  Signals Ledger (per-person, account-isolated, threaded, deduplicated, FTS5 + ColBERT)
        │
        ├──► Classified by project ──► Context / Intentions / Command
        │
        └──► Autonomous Persistent Systems (3-tier funnel → v2 multi-harness runs)
```

## Architecture

| Layer | Modules | What it does |
|---|---|---|
| **1. Signals Domain & Per-Person Store** | `signals.js` (pure), `signals-store.js` (`person-ops.js 'signals'`) | Account-isolated (`design/106`) per-person SQLite WAL ledger (`~/notes/chattering/signals/signals.sqlite`), `connectors.json` (`0600`), `rules.json`, `cursors.json`, and `snapshots/`. Idempotent upsert by `dedupeKey`, threading by `threadId`, explicit provenance (`trust: self \| trusted \| external`), HTML-to-text sanitization, and deterministic project/filter matching. |
| **2. Universal Connectors** | `signal-connectors.js`, `imap-client.js`, `web-watcher.js`, `desktop-notif-watch.js`, `hotkeys-device.js`, `browser-extension/`, `android/.../SignalNotifListener.kt` | Runs strictly as the person (`person-ops.js 'connector'`). Five pillars: **GitHub** (`gh` CLI or PAT), **Email** (zero-dep TLS IMAP4rev1 + Gmail API + `notmuch`), **Slack** (Socket Mode WS, Web API poll, or Browser Web Watcher fallback), **General Web Watchers** (`agent-browser` CDP over Unix socket on `spark`/`xps`/`local`, supporting `periodic_check` + `keep_open` live MutationObserver/Notification tap + smart text-diff + login-wall detection, plus browser extension parity for Windows/Lilly), and **Phone/Desktop Notifications** (Android `NotificationListenerService` with offline spool + Linux D-Bus monitor). Meetings (`design/117`) and Reading (`design/111`) also emit Signals automatically. |
| **3. Autonomous Persistent Systems** | `systems.js` (pure), `systems-store.js` (`person-ops.js 'systems'`), `systems-engine.js` (zero-fs hub coordinator) | Human-editable definitions on disk (`~/notes/chattering/systems/<slug>/system.json` + `prompt.md` + optional `probe.sh`), run ledger (`runs.sqlite`), timezone-aware cron/interval scheduler, local shell check probes, authenticated webhooks, and **3-tier execution funnel** (Tier 0 deterministic filter → optional Tier 1 FunctAI `system_gate` logged in `#programs` → Tier 2 real v2 conversation on any of the 5 harnesses with `system_notify` tool). |
| **4. Search, Memory, MCP & UI** | `searchindex.js`, `records.js`, `ai-programs.js`, `chattering` CLI, `chattering-mcp.js`, `signals-systems-ui.js`, `signals-systems.css`, `app.html` | Full FTS5 + ColBERT search (`type:signal`), CLI `chattering signals` / `chattering systems`, MCP tools (`signals_search`, `signals_recent`, `system_notify`, `systems_list`, `system_create`), Frog tools, and progressive-disclosure `#systems` (`Shift+Y`) workspace (Systems overview + natural-language creator, Signals context feed, Sources/Connectors manager). |

## Key decisions & trade-offs, stated

1. **Three-tier execution funnel (0-token filter → optional cheap AI gate → full harness run).**
   Running a full coding agent on every email, Slack message, or phone ping would exhaust quotas and create noise. Deterministic filters run in <1 ms at 0 tokens; optional semantic conditions run through a lightweight FunctAI program (`system_gate` / `signal_classify`) that is logged and ratable in `#programs` (`design/74`); heavy agent turns only wake on real matches.
2. **Defense-in-depth against prompt injection on untrusted triggers.**
   External signals (`email`, `github`, `android`, `web`, shared `slack`) are tagged `trust: "external"` and wrapped in explicit `<untrusted_signal>` data fences. Any system triggered by an `external` signal is **clamped to `ask` (human approval via v2 `approvals` + phone push)** if configured for `full`, unless the user explicitly sets `allowExternalFull: true`. Auto-executing a `command`-classified signal requires verified `self` trust.
   *Trade-off:* First-time setup of an external-triggered write workflow requires either approving the first action on your phone or explicitly opting into `allowExternalFull`.
3. **Zero external npm dependencies for IMAP, Cron, and Web Watchers.**
   Built-in `node:tls` IMAP4rev1 client (`imap-client.js`), pure JS cron scheduler (`systems.js`), built-in `WebSocket` for Slack Socket Mode, and direct `http`-over-Unix-socket CDP client for `agent-browser` (`web-watcher.js`). Keeps `runtime/package-lock.json` untouched and published account runtimes fast.
   *Trade-off:* `imap-client.js` implements the practical RFC 3501 subset used by Gmail, Google Workspace, Fastmail, Outlook, iCloud, and Dovecot (TLS, LOGIN/XOAUTH2, SELECT, UID SEARCH/FETCH, MIME text/HTML + base64/QP decoding), not obscure RFC extensions like nested `message/rfc822` digests.
4. **General Web Watchers via invisible CDP hidden targets (`agent-browser`) + Browser Extension.**
   Arbitrary logged-in web apps (Prolific chat, Shopify admin, locked-down Slack workspaces, corporate webmail, X) are watched using the user's real everyday Chromium profile without API keys or OAuth approvals. `web-watcher.js` creates windowless, tabless Chromium CDP targets (`Target.createTarget({ url: 'about:blank', hidden: true })`) with a desktop viewport override, `setTimeout(16)` rAF driver, and silenced focus/media/Notification preload — so polling NEVER flashes tabs in VerticalTabs, steals focus, or triggers Wayland/Niri workspace jumps. Visible tabs are refused by default unless `allowVisibleTab: true` is explicitly opted in.
   *Trade-off:* Browser watchers require the target machine's Chromium (`spark`, `xps`, or Lilly's browser extension) to be running and signed in, and loading pages like `x.com/notifications` can clear their web unread dot; when a session expires, the watcher flags `needs_signin` and sends one alert instead of looping. Prefer read-only official APIs (Gmail, GitHub, Prolific, Slack API) or Android notifications whenever available for 24/7 zero-browser capture.
5. **Android vs. iPhone asymmetry.**
   Android's `NotificationListenerService` captures X, SMS, Messenger, and arbitrary app alerts natively with offline spooling. iOS forbids third-party apps from reading other apps' notifications; Lilly gets full parity through first-class GitHub/Email/Slack/Meetings/Reading connectors, Windows Chrome extension Web Watchers, and optional iOS Shortcuts → authenticated system webhook.
6. **Per-person strict privacy (`design/106`) and honest intent provenance (`design/27`).**
   Every signal, connector credential, and system lives in that person's own home and runs strictly under their OS account (`policy.js`: `member`, `ACCOUNT_ROUTES: 'theirs'`). Signals never leak across accounts and never silently overwrite verified human `intent.md`.
7. **Every autonomous run is a real v2 conversation, silent until noteworthy.**
   Runs live in `v2-notebook.db` (tagged `meta.systemId`, hidden from sidebar noise unless they call `system_notify` or are opened manually), giving Step Ribbon, Trace Studio, diffs, approvals, and full human takeover for free.
