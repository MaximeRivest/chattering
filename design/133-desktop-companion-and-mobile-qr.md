# 133 · Zero-CLI Desktop Companion & Unified Mobile QR / OIDC Onboarding

**Status:** Implemented.
**Builds on:** [design/72](72-company-signin.md) (OIDC company sign-in), [design/85](85-anywhere.md) (Chattering Anywhere & QR), [design/106](106-actors-and-the-unprivileged-hub.md) (Unprivileged Hub & disk-ratchet), [design/117](117-meetings.md) (bot-free dual-track meeting capture), [design/122](122-remote-hands-bridge.md) (Networked Remote Hands Bridge), [design/124](124-team-deploy-and-lifecycle.md) (Team Setup Wizard & RBAC), [design/129](129-rockfrog-team-relay.md) (`*.rockfrog.team` zero-DNS team address).

---

## 1. Problem & Goal

With `design/122` (Remote Hands Bridge), `design/123` (cross-platform meeting capture), and `design/129` (`*.rockfrog.team`), a startup team can self-host a Chattering Hub and give teammates HTTPS + OIDC access in minutes. Two last-mile onboarding walls remained for non-technical teammates (designers, PMs, researchers, and engineers who just want it to work):

1. **Laptop setup required memorizing CLI flags:** Connecting a laptop for local-folder Remote Hands (`chattering node pair <url> --mode laptop --allow-dir ~/Projects --max-access ask && chattering node run`), checking bot-free meeting audio readiness (`chattering meetings doctor`), and configuring login autostart all required terminal commands.
2. **Phone onboarding split between personal Anywhere and company Hubs:** Personal Chattering had a one-scan QR code in Settings → Machines (Anywhere), while company Hubs (especially with `*.rockfrog.team` + OIDC) had no unified QR code card in **Settings → team** for members, and the Android app's direct-server connection path had four real blockers against OIDC-protected HTTPS company Hubs.

**Mission R3 closes both gaps cleanly with zero external npm dependencies:**

1. **Zero-CLI Desktop Companion (`companion/desktop-companion.js` + `companion/ui.html`):** A calm, double-clickable local companion launcher (`chattering companion` or `node companion/desktop-companion.js`) serving a loopback-only web UI (`http://127.0.0.1:<port>`) across macOS, Windows, and Linux — supporting Hub URL / invite-link paste, visual folder picker + access-level radio cards, TV-code pairing with one-click Hub approval and auto-connect, live Pause/Resume, Meeting Capture Readiness Check, and previewable/reversible Start on Login manifests.
2. **Unified Mobile QR + Laptop Onboarding (`GET /api/team/mobile-qr` + UI):** A member-accessible Hub endpoint and crisp **"Get Chattering on your phone & laptop"** card in **Settings → team** (plus optional direct-Hub shortcut in **Settings → Machines / Anywhere**) providing one live scannable SVG QR code for the Hub URL, Android APK download, iPhone *Add to Home Screen* 2-step hint, OIDC sign-in indicator, and copyable Desktop Companion launch command.
3. **Android Direct Company HTTPS + OIDC Compatibility:** Fixes in `MainActivity.kt`, `ServerReach.kt`, `AndroidManifest.xml`, and `activity_main.xml` so teammates can scan their Hub QR code or enter `https://acme.rockfrog.team` without a `lan-token`, complete OIDC redirects cleanly, and persist their session cookie.

---

## 2. Desktop Companion Architecture

```text
  Teammate's Laptop (macOS / Windows / Linux)
  ┌─────────────────────────────────────────────────────────────────────┐
  │  Browser tab: http://127.0.0.1:<port>/  (companion/ui.html)         │
  │    - Light / Dark / Binary E-Ink themes                             │
  │    - Hub URL (or Team Invite paste) · Folder picker · Access radios │
  │    - TV-code pairing + "Open Hub to Approve" + auto-connect         │
  │    - Live Pause/Resume · Meeting Capture Doctor · Start on Login    │
  └──────────────────────────┬──────────────────────────────────────────┘
                             │ 127.0.0.1 only (Host + Origin + CSRF token)
                             ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │  companion/desktop-companion.js (zero external npm deps)            │
  │    ├── pairWithHub() ─────────► POST /api/v2/remote-hands/pair      │
  │    │                            POST /api/v2/remote-hands/pair/poll │
  │    ├── RemoteHandsAgent ──────► WSS  /api/v2/remote-hands/ws        │
  │    │     ├── Client-side canonical folder allowlist (fail-closed)   │
  │    │     ├── Client-side maxAccess clamp (look / ask / full)        │
  │    │     └── Instant local Pause switch + 0600 control socket       │
  │    ├── meeting-capture-platform.js :: runMeetingsDoctor()           │
  │    └── Pure OS autostart generators (macOS / Linux / Windows)       │
  └─────────────────────────────────────────────────────────────────────┘
                             │ Outbound HTTPS / WSS only (zero inbound ports)
                             ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │  Self-Hosted Chattering Hub (server.js)                             │
  └─────────────────────────────────────────────────────────────────────┘
```

### Components & Zero Hub Disk-Ratchet Impact

| File | Role | Loaded by `server.js`? |
|---|---|---|
| `companion/desktop-companion.js` | Standalone local HTTP companion daemon, pairing orchestrator, `RemoteHandsAgent` supervisor, folder browser, meeting doctor runner, and cross-platform autostart manifest generator (`runCli`, `createDesktopCompanion`, `normalizeHubUrl`, `buildAutostartSpec`, `installAutostart`, `removeAutostart`). | **No** (client-side only; zero Hub disk-ratchet impact). |
| `companion/ui.html` | Self-contained, zero-CDN, single-file UI with Light, Dark, and Binary E-Ink themes matching `design/tokens.css`. | **No** (read and served locally by `desktop-companion.js`). |
| `chattering` | Dispatches `chattering companion [opts]` directly to `companion/desktop-companion.js` (mirroring `chattering node`). | **No**. |

### Local Loopback API Contract (`http://127.0.0.1:<port>`)

| Endpoint | Method | Purpose |
|---|---|---|
| `/` | `GET` | Serves `companion/ui.html` with injected per-process CSRF token (`__COMPANION_TOKEN__`), strict CSP, and `Cache-Control: no-store`. |
| `/api/status` | `GET` | Returns companion state, platform/hostname, default `~/Projects` path, sanitized saved node config (**never** raw `chn_...` token), active pairing state, live `RemoteHandsAgent` telemetry, autostart summary, and cached meeting doctor report. |
| `/api/hub/validate` | `POST` | Validates and normalizes a raw Hub URL or pasted Team Invite link into its clean origin (`https://...`), rejecting insecure non-loopback `http://`, embedded credentials, and cloud metadata IPs. |
| `/api/folders/browse` | `POST` | Lists child directories under a chosen local folder (default `$HOME`) so non-technical teammates can pick allowed directories visually. |
| `/api/pair/start` | `POST` | Starts real `pairWithHub()` flow against `POST <hub>/api/v2/remote-hands/pair`, returns immediately with `{ code, approveUrl, expiresIn, expiresAt }`, continues polling in background, and **automatically launches `RemoteHandsAgent`** once approved. |
| `/api/pair/cancel` | `POST` | Aborts an in-flight pairing poll. |
| `/api/open-approve` | `POST` | Opens ONLY the active pairing `approveUrl` in the OS default browser via `platform.openCommand()`. |
| `/api/connect` | `POST` | Starts or reconnects `RemoteHandsAgent` using saved `0600` credentials. |
| `/api/disconnect` | `POST` | Cleanly disconnects `RemoteHandsAgent` while keeping saved pairing credentials. |
| `/api/config` | `POST` | Updates `name`, `allowedDirs`, and `maxAccess` (`look` / `ask` / `full`) in `remote-node.json` (`0600`) and applies them live (reconnecting cleanly if online so Hub metadata updates). |
| `/api/pause` / `/api/resume` | `POST` | Instant local kill-switch (`agent.setLocalPaused(true/false)`), immediately rejecting new runs on the laptop and syncing pause state to the Hub. |
| `/api/forget` | `POST` | Stops `RemoteHandsAgent` and removes local `remote-node.json`. |
| `/api/meetings/doctor` | `GET`/`POST` | Executes `meeting-capture-platform.js` `runMeetingsDoctor()` and returns structured platform audio/call-detection checks and fix hints. |
| `/api/autostart` | `GET` | Returns OS-appropriate startup manifest preview (`filePath`, `content`, `installed`, `kind`, `activateHint`, `removeHint`). |
| `/api/autostart/install` | `POST` | Writes the previewed OS startup file (`macOS` LaunchAgent `.plist`, `Linux` `systemd --user` `.service`, or `Windows` silent `.vbs` in Startup folder) cleanly and reversibly. |
| `/api/autostart/remove` | `POST` | Deletes the installed OS startup file (and runs best-effort `systemctl --user disable` / `launchctl unload` when active). |

### Cross-Platform Start on Login Manifests

All three generators are pure functions (`buildAutostartSpec({ platform, homeDir, nodePath, scriptPath, configPath, port, env })`) so the user can preview the exact file before enabling and remove it in one click:

- **macOS (`darwin`):** `~/Library/LaunchAgents/ai.rockfrog.chattering.companion.plist` — XML plist (`RunAtLoad`, `KeepAlive` on non-zero exit, `--no-browser`, logs to `~/Library/Logs/chattering-companion.log`), with strict XML entity escaping.
- **Linux (`linux`):** `~/.config/systemd/user/chattering-companion.service` — `systemd --user` unit (`ExecStart` with proper systemd argument quoting, `--no-browser`, `Restart=on-failure`, `WantedBy=default.target`).
- **Windows (`win32`):** `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Chattering Companion.vbs` — zero-dependency silent `WScript.Shell.Run ..., 0, False` launcher so login never flashes a black console window (honoring Chattering's no-terminal-popups requirement).

---

## 3. Unified Team & Personal Mobile QR + OIDC Onboarding

### Hub API: `GET /api/team/mobile-qr`

- **Policy classification (`policy.js`):**
  - `ROUTES`: `'GET /api/team/mobile-qr': 'member'`
  - `ACCOUNT_ROUTES`: `'GET /api/team/mobile-qr': 'index'`
- **Defense-in-depth:** `team-admin-routes.js` checks `identity && identity.user && identity.user.scope !== 'guest'` so guests always receive `403`, while every non-guest team member (and owner/admin) receives `200`.
- **Hub URL resolution order:**
  1. `CHATTERING_PUBLIC_URL` environment variable (`source: 'env'`)
  2. `appSettings.publicUrl` (`source: 'settings'`)
  3. Active `teamRelay.status().publicUrl`, e.g. `https://acme.rockfrog.team` (`source: 'teamRelay'`)
  4. Current HTTP request origin (`source: 'requestOrigin'`)
- **Payload shape:**
  - `hubUrl`, `hubUrlSource`, `isHttps`, `isLoopback`
  - `qrSvg` — Crisp black-on-white SVG QR encoding `hubUrl` (via `anywhere-home.js` `qrSvg()`, zero external deps; scans reliably in Light, Dark, and Binary E-Ink)
  - `androidApkUrl` — `<hubUrl>/chattering.apk` when a local `chattering.apk` is bundled beside `server.js` (checked with `// hub-own:` mark), otherwise the signed GitHub release (`anywhereLib.ANDROID_APK_URL`)
  - `androidVersion` — from `package.json` `androidApp`
  - `android` — `{ apkUrl, githubApkUrl, localApkAvailable, version, deepLink: 'chattering://hub?url=...', apkQrSvg }`
  - `iphonePwa` — `{ url: hubUrl, steps: [ ...2-step Safari Add to Home Screen instructions... ] }`
  - `oidcEnabled` (`boolean`) and `oidcName` (`string`)
  - `companion` — `{ command: 'chattering companion --hub ...', npxCommand: 'npx --yes github:MaximeRivest/chattering companion --hub ...', nodeCommand: 'node companion/desktop-companion.js --hub ...' }`

### UI Integration

1. **Settings → team (`team-setup-ui.js` + `team-setup.css`):**
   - Renders the **"Get Chattering on your phone & laptop"** card for **all team members** (not just admins!), showing:
     - The live scannable SVG QR code for the Hub URL (plus toggle to show the Android APK download QR)
     - Sign-in mode pill (`Company SSO (OIDC)` when `oidcEnabled`, or `Token / Invite sign-in`)
     - Direct **Download Android APK** button + **iPhone (Safari PWA)** 2-step *Add to Home Screen* guide
     - One-click copyable **Desktop Companion** launch command (`chattering companion --hub ...`) with toggleable `npx` zero-clone variant
   - Non-admin members see this card immediately on Settings → team above a concise notice that SSO/offboarding/audit controls require an admin. Admins see it right alongside the Zero-DNS Team Address card (and claiming/updating the public URL refreshes the QR live).
2. **Settings → Machines / Anywhere (`anywhere-ui.js`):**
   - When the Hub has a public HTTPS URL (e.g., `*.rockfrog.team` or company domain), surfaces a compact **"Open this Hub directly on your phone (QR / SSO)"** section backed by `/api/team/mobile-qr` so teammates who open Settings → Machines also reach the same QR without hunting.

---

## 4. Android Direct Company HTTPS + OIDC Audit & Fixes

An audit of `android/app/src/main/java/app/rockfrog/chattering/` (`MainActivity.kt`, `ServerReach.kt`, `AnywhereShell.kt`, `AndroidManifest.xml`, and `activity_main.xml`) uncovered **five concrete blockers** for direct company HTTPS + OIDC onboarding:

| # | Blocker Found in Audit | Impact | Fix Applied |
|---|---|---|---|
| 1 | `MainActivity.openServer()` failed on HTTP `401`/`403` from `ServerReach.probe()` even when `pin` (token) was empty. | Teammates connecting to an OIDC-protected Hub without a `lan-token` were blocked at the setup screen with `"the token is wrong"` and never saw the Hub's OIDC sign-in button. | When `pin.isEmpty()`, HTTP `200`, `401`, or `403` from `/api/voice/state` proves the Hub answered and loads `$base/` in WebView so existing session cookies or `/auth/sso` sign-in take over. Wrong-token errors only trigger when a non-empty `pin` was supplied. |
| 2 | `ServerReach.normalizeBase()` defaulted scheme-less hostnames to `http://`. | Typing `acme.rockfrog.team` or `chattering.yourcompany.com` sent cleartext HTTP and broke OIDC `https://` redirect URIs. | Default scheme-less private/LAN/Tailscale/loopback hosts to `http://`, and all public hostnames to `https://`. Added `normalizeHubOrigin()` for QR/deep-link origin extraction. |
| 3 | Default Android WebView UA includes `; wv)`, `deviceScript()` injected Chattering theme/localStorage onto third-party IdP pages during OIDC redirects, and cookies weren't flushed after OIDC callback. | Google OAuth (`accounts.google.com`) rejects `; wv)` UAs with `403 disallowed_useragent`; mutating DOM/localStorage on Okta/Entra/Google pages is unsafe; un-flushed cookies could be lost on immediate app kill. | Strip `; wv)` and `Version/x.y` from WebView UA; enable `javaScriptCanOpenWindowsAutomatically = true` (keeping `supportMultipleWindows = false` so OIDC redirects stay inside the WebView cookie jar); scope `deviceScript()` strictly to `isChatteringOrigin(url)`; flush `CookieManager` on `onPageFinished` for Chattering origins. |
| 4 | `AppBridge.scanCode()`, `AppBridge.openLink()`, `onCreate()`, `onNewIntent()`, and `AndroidManifest.xml` only accepted Anywhere `#pair=` links. | Scanning a Company Hub QR code (`https://acme.rockfrog.team` or `chattering://hub?url=...`) inside the Android app showed `"That is not a Chattering pairing code."` | Extended `scanCode()`, `openLink()`, `onCreate()`, and `onNewIntent()` with `extractDirectHubUrl()` + `openDirectHub()` supporting `chattering://hub?url=https://...` and direct HTTPS Hub URLs (plus `*.rockfrog.team` & `chattering://hub` intent filters in `AndroidManifest.xml`). |
| 5 | `activity_main.xml` framed direct-server mode exclusively around Tailscale IPs + `~/.cache/chattering/lan-token`. | Confused company teammates who sign in via SSO/OIDC. | Updated hints to show `https://acme.rockfrog.team` and explicitly mark `token` as optional for SSO/OIDC Hubs. |

### Explicit Trade-Off: In-WebView OIDC vs. Chrome Custom Tabs

We keep the OIDC authorization redirect inside `MainActivity`'s WebView (rather than launching Chrome Custom Tabs) because Chattering's `/auth/sso/callback` issues an `HttpOnly` browser session cookie bound to the browser cookie jar: Chrome Custom Tabs maintain a separate cookie store from Android `WebView`, so signing in via Custom Tabs without a dedicated native one-time code-exchange handoff endpoint would leave the Android app still signed out.

- **Works immediately today:** Okta, Microsoft Entra ID, Keycloak, Authentik, Auth0, GitHub, and standard OIDC IdPs work inside WebView with third-party cookies enabled, authenticator app URI handoffs (`openOutside`), and normalized User-Agent.
- **Explicit limitation to disclose:** Google Workspace (`accounts.google.com`) periodically enforces stricter WebView detection beyond the `; wv` User-Agent token (e.g., `X-Requested-With` header / WebView heuristics). Supporting Chrome Custom Tabs with a short-lived PKCE native-app callback (`chattering://auth-callback?code=...`) is the right follow-up if Google blocks WebView logins for a team; until then, Android teammates on Google Workspace can always use Chattering directly as a Chrome PWA (or via Chattering Anywhere pairing), which works with zero WebView restrictions.

---

## 5. Threat Model & Security Controls

| Threat | Attack Vector | Mitigation |
|---|---|---|
| **DNS rebinding against Desktop Companion** | Attacker webpage resolves `evil.example` → `127.0.0.1:<port>` to invoke `/api/pair/start` or `/api/config` | Strict `127.0.0.1` listen bind + authoritative `Host` header allowlist (`127.0.0.1:<port>` / `localhost:<port>` only; all others receive `403`). |
| **Cross-site CSRF from another browser tab** | Malicious website posts to `http://127.0.0.1:<port>/api/pair/start` or `/api/autostart/install` | Rejects `Sec-Fetch-Site: cross-site`/`same-site`, validates `Origin` against loopback origin, AND requires a per-process 256-bit `X-Companion-Token` header on every mutating request (`POST`/`PUT`/`DELETE`). |
| **Arbitrary URL execution via `/api/open-approve`** | Passing `file://` or attacker URL to `openCommand()` | `/api/open-approve` accepts **no** URL from the caller; it only opens the server-held `approveUrl` generated by the current active pairing session. |
| **Invite secret leakage when pasting Team Invite links** | Teammate pastes `https://acme.rockfrog.team/?invite=SECRET` into Companion Hub URL field | `normalizeHubUrl()` strips path, query string, and hash immediately — keeping ONLY `https://acme.rockfrog.team` before any network call or persistence. |
| **Node bearer token (`chn_...`) exposure** | Inspecting Companion `/api/status` or browser DOM | Companion stores `remote-node.json` with `0600` permissions and never returns `token` over HTTP (only a masked `tokenHint` like `chn_…xxxx`). |
| **Guest scraping team onboarding details** | Project guest calling `GET /api/team/mobile-qr` | Classified as `member` in `policy.js` (`ROUTES` + `ACCOUNT_ROUTES: 'index'`) AND double-checked in `team-admin-routes.js` (`scope === 'guest'` → `403`). |
| **Untrusted Hub URL injection via Android QR/deep link** | Scanning a `javascript:` or plaintext `http://evil.com` QR | `ServerReach.normalizeHubOrigin()` rejects non-HTTP(S) schemes, embedded credentials, and plaintext `http://` for non-private hosts; `isChatteringOrigin()` prevents theme/JS injection on third-party IdP pages. |

---

## 6. Verification

Automated verification lives in `test/desktop-companion-and-qr.test.js`:
1. Hub URL normalization & invite-link stripping (TLS enforcement, loopback allowance, metadata/credential rejection).
2. Cross-platform Start on Login manifest generation (macOS `.plist` XML escaping, Linux `systemd --user` unit quoting, Windows silent `.vbs` launcher) plus real temp-HOME install/status/remove round-trip.
3. Desktop Companion loopback security (DNS-rebinding `Host` rejection, cross-origin `Origin`/`Sec-Fetch-Site` rejection, missing/invalid CSRF token rejection, zero `chn_...` leakage in `/api/status`).
4. Live end-to-end Desktop Companion ↔ real in-process Chattering Hub (`server.js`): `POST /api/pair/start` → real Hub `POST /api/v2/remote-hands/pair` → owner approves `/api/v2/remote-nodes/pair/approve` → companion auto-connects outbound WS → Hub sees laptop `online` with client-enforced folder allowlist & `ask` cap → `POST /api/pause` → Hub sees `paused` → `POST /api/resume` → Hub sees `online` → `GET /api/meetings/doctor` returns structured readiness report.
5. `GET /api/team/mobile-qr` RBAC (`owner` 200, `member` 200, `guest` 403) + valid SVG QR encoding Hub URL + OIDC/APK/companion payload + `TeamSetupUI` rendering check for both admins and non-admin members.
6. `companion/ui.html` inline `<script>` validated with `node:vm` `new vm.Script(...)` and Light/Dark/Binary E-Ink theme markers verified.
7. Policy completeness (`test/policy.test.js`) and Hub disk-ratchet (`test/disk-ratchet.test.js`) pass with zero baseline raises.
