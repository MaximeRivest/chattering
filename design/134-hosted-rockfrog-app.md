# 134 · Hosted `app.rockfrog.ai` Mode (`CHATTERING_HOSTED_APP=1`)

**Status:** Implemented.
**Builds on:** [design/46](46-users-and-multiplayer.md) (Users & Multiplayer), [design/56](56-front-door.md) (Front Door & Rate Limiting), [design/69](69-policy.md) (Closed-by-Default Route Policy), [design/72](72-company-signin.md) (OIDC Sign-In), [design/73](73-ai-accounts.md) (AI Accounts), [design/106](106-actors-and-the-unprivileged-hub.md) (Hub Disk-Ratchet & Isolation), [design/122](122-remote-hands-bridge.md) (Networked Remote Hands Bridge), [design/131](131-solo-onboarding-and-harness-install.md) (Solo Onboarding), [design/133](133-desktop-companion-and-mobile-qr.md) (Desktop Companion & Mobile QR).

---

## 1. Purpose & Product Shape

Chattering is local-first and owner-controlled by design, but requiring a first-time visitor to install Node, run a server, and configure reverse proxies before trying their first conversation creates an unnecessary barrier.

**Hosted `app.rockfrog.ai` Mode (`CHATTERING_HOSTED_APP=1` or `settings.hostedApp === true`)** turns Chattering into a zero-install public web and mobile workspace where anyone can:

1. **Sign up in one click** with **Google** (OIDC + PKCE `S256`) or **GitHub** (OAuth2 + PKCE `S256` + primary verified email) — zero install tokens, zero CLI setup.
2. **Bring their own AI subscriptions** — sign into **their own** **OpenAI / Codex**, **Anthropic / Claude**, **Antigravity (Google)**, and **Meta Muse** plans (or paste their own API keys) inside a strictly isolated per-user cloud workspace. Rockfrog never pools, resells, or shares one user's AI credentials with another user or with the Hub operator.
3. **Take their workspace everywhere with zero lock-in**:
   - **Phone:** Instant scannable QR code (`GET /api/team/mobile-qr`) for iPhone Safari PWA or signed Android APK.
   - **Laptop (local files):** One-click **"Connect my laptop"** into the Remote Hands Desktop Companion (`Settings → compute nodes`, `design/122` + `design/133`) so agents can run in the cloud *or* directly against local folders with zero SSH.
   - **Company Hub or self-hosting:** One-click **"Add a Company Hub"** switcher plus one-click **"Export my workspace"** (`GET /api/hosted/export`) producing a clean, credential-free portable archive of the user's own workspace files and conversations.

When `CHATTERING_HOSTED_APP` is unset (the default for solo desktops and self-hosted team hubs), none of the public self-signup routes are active and existing behavior is completely unchanged.

---

## 2. Per-User Isolated Workspace & Credential Layout

Every hosted user `userId` (strictly validated against `/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/`, canonicalized under `DATA_DIR/hosted-users/`) receives an isolated directory tree owned by the Hub (`0700` directories, `0600` credential files, all Hub filesystem accesses explicitly audited with `// hub-own:`):

```text
DATA_DIR/hosted-users/<userId>/           (0700)
├── workspace/                            (0700)  User's cloud workspace root (default cwd)
│   └── README.md                                 Calm starter welcome (created once if empty)
└── home/                                 (0700)  Isolated HOME for every harness & login flow
    ├── .config/                          (0700)  XDG_CONFIG_HOME
    │   └── muse/auth.json                (0600)  Meta Muse subscription credentials
    ├── .local/
    │   ├── share/                        (0700)  XDG_DATA_HOME
    │   │   ├── muse/                             Meta Muse native sessions & model catalog
    │   │   ├── chattering/                       User-scoped Chattering data dir
    │   │   └── chattering-v2/                    User-scoped Pi session storage
    │   └── state/                        (0700)  XDG_STATE_HOME
    ├── .cache/                           (0700)  XDG_CACHE_HOME
    ├── .pi/agent/                        (0700)  PI_CODING_AGENT_DIR
    │   ├── auth.json                     (0600)  Per-user API keys & Pi OAuth tokens
    │   ├── models.json                   (0600)
    │   └── settings.json                 (0600)
    ├── .claude/                          (0700)  CLAUDE_CONFIG_DIR
    │   └── .credentials.json             (0600)  Claude Code OAuth credentials
    ├── .claude-accounts/                 (0700)  CHATTERING_CLAUDE_ACCOUNTS_DIR
    ├── .codex/                           (0700)  CODEX_HOME
    │   └── auth.json                     (0600)  OpenAI Codex subscription credentials
    └── .gemini/
        └── antigravity-cli/              (0700)  Antigravity OAuth & conversation DBs
            └── antigravity-oauth-token   (0600)
```

### Five-Harness Environment Matrix (`hosted-user-env.js`)

`hostedUserEnv(userId, { dataDir, baseEnv, harnessBinDir })` builds a clean child environment for every per-user `v2/hands/worker.js` pool (`local:<userId>`) and every per-user OAuth login child process:

| Harness | Primary Env Vars | Credential & State Isolation |
|---|---|---|
| **Pi** (`pi`) | `PI_CODING_AGENT_DIR`, `PI_AGENT_DIR`, `HOME`, `CHATTERING_V2_DATA_DIR` | Reads/writes strictly `.../home/.pi/agent/auth.json` and `.../home/.pi/agent/sessions/` |
| **Claude Code** (`claude`) | `CLAUDE_CONFIG_DIR`, `CHATTERING_CLAUDE_ACCOUNTS_DIR`, `HOME` | Reads/writes strictly `.../home/.claude/.credentials.json`, `.../home/.claude.json`, and `.../home/.claude/projects/` |
| **OpenAI Codex** (`codex`) | `CODEX_HOME`, `HOME` | Reads/writes strictly `.../home/.codex/auth.json` and `.../home/.codex/sessions/` |
| **Antigravity** (`agy`) | `HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME` | Automatically resolves `.../home/.gemini/antigravity-cli/` via `HOME` |
| **Meta Muse** (`muse`) | `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME` | Automatically resolves `.../home/.config/muse/` and `.../home/.local/share/muse/` |

### Hub Secret Scrubbing

Before setting the user's isolated variables, `hostedUserEnv()` strips all Hub-operator credentials and control-plane secrets from the inherited `process.env` — including `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, `OPENROUTER_API_KEY`, `META_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `DEEPGRAM_API_KEY`, `ELEVENLABS_API_KEY`, `TYPESAFE_API_KEY`, `CHATTERING_TOKEN`, `CHATTERING_TOKEN_FILE`, `CHATTERING_GOOGLE_CLIENT_SECRET`, `CHATTERING_GITHUB_CLIENT_SECRET`, and all `CHATTERING_*_KEY` vault master keys. Managed harness binaries remain discoverable via `CHATTERING_HARNESS_BIN_DIR` + `PATH` without exposing the Hub's `CHATTERING_DATA_DIR`.

---

## 3. Public Self-Signup Security (`hosted-auth.js` + `oidc.js`)

### Authentication Flows

| Route | Method | Security Controls |
|---|---|---|
| `/login` | `GET` | Public Rockfrog sign-in page (`200 OK`) showing **Continue with Google** and **Continue with GitHub** buttons (configured exclusively via env vars; zero hardcoded secrets). Redirects to `/` if already signed in. |
| `/auth/google` | `GET` | Initiates Google OIDC Authorization Code flow (`https://accounts.google.com`, `openid email profile`, PKCE `S256`, cryptographic `state` + `nonce`, 10-minute TTL, bounded pending state map). |
| `/auth/google/callback` | `GET` | Behind `signInLimiter` (`gate()`). Verifies one-time `state` (replay-proof), exchanges code with PKCE `code_verifier`, verifies ID token signature via JWKS (`oidc.js`), checks `iss`, `aud`, `exp`, `iat`, `nonce`, `sub`, and requires `email_verified === true`. |
| `/auth/github` | `GET` | Initiates GitHub OAuth2 flow (`read:user user:email`, cryptographic one-time `state`, PKCE `S256`, 10-minute TTL). |
| `/auth/github/callback` | `GET` | Behind `signInLimiter` (`gate()`). Verifies one-time `state`, exchanges code via `POST /login/oauth/access_token` (SSRF-validated URL, `redirect: 'manual'`, 15s timeout), fetches `GET /user` and `GET /user/emails`, and selects the **primary verified** email (`primary === true && verified === true`). Rejects accounts with no verified email. |

### Identity, Privilege & Multi-Tenant Invariants

1. **No privilege escalation — ever:** Self-signup always provisions `role: 'member'`, `scope: 'household'`. A public Google or GitHub login can **never** create or promote an `owner` or `admin`, and never merges into an existing `owner` account by email.
2. **Stable `(iss, sub)` binding:** Returning users are looked up strictly by `(sso.iss, sso.sub)`. Unverified or cross-provider email collisions never hijack an existing user's workspace. Disabled users remain blocked (`403`).
3. **Waitlist / Soft-Launch Gate:**
   - `CHATTERING_HOSTED_ALLOWED_EMAILS` (comma/whitespace-separated exact emails and `@domain` patterns) restricts new sign-ups to allowlisted addresses/domains.
   - `CHATTERING_HOSTED_INVITE_ONLY=1` blocks all new self-signups not on the allowlist while permitting already-provisioned users to keep signing in.
4. **Strict Tenant Privacy & Isolation in Hosted Mode:**
   - **Roster & presence isolation:** In hosted mode, non-owner members receive ONLY themselves (`[me]`) from `GET /api/users` and `GET /api/settings`, and receive empty `presence` (`[]`) so strangers on `app.rockfrog.ai` never observe each other's names, emails, or active routes.
   - **Conversation isolation:** In hosted mode, non-owner members can see/act ONLY on v2 conversations where `conv.ownerId === req.identity.user.id` (or explicitly shared via `accessRules`), and cannot read the Hub's Classic v1 transcripts.
   - **Filesystem path isolation:** `assertPathAccess` strictly confines non-owner members to canonical paths inside their own `DATA_DIR/hosted-users/<userId>/workspace/`. Even their own `home/` credential directory is excluded from the workspace file browser to prevent accidental secret display.
   - **Owner routes remain locked (`403`):** Every owner-classified route in `policy.js` (`/api/ai*`, `/api/settings` PUT/POST, `/api/team/*`, `/api/invites`, `/api/accounts`, `/api/harnesses/*`, `/api/app/*`, etc.) returns `403` to every hosted member.

### Explicit Security Trade-Off & Hardening Roadmap

In single-container/single-UID deployments of `CHATTERING_HOSTED_APP=1`, `hosted-user-env.js` enforces strict application-layer and environment-variable isolation (separate `v2/hands/worker.js` processes per user, separate `0700` home/workspace directories, scrubbed Hub secrets, strict path containment in HTTP/WS handlers). However, **OS-level process isolation is NOT automatically enforced when two users share the same Linux UID** if an arbitrary shell tool runs un-sandboxed.

For adversarial public-internet shell execution at production scale:
- Pair `CHATTERING_HOSTED_APP=1` with **per-tenant Linux OS accounts** (`design/105`, `design/106`) or Linux **bubblewrap** (`bwrap`) / **Firecracker / gVisor microVMs** per tenant workspace, and set default hosted agent access to `ask` or `look` when microVMs are not active.
- This trade-off is stated explicitly in `deploy/hosted-app/README.md` so operators choose the right compute isolation tier before opening arbitrary shell execution to the public internet.

---

## 4. Per-User BYO AI Subscriptions API (`hosted-ai-accounts.js`)

All routes below are classified in `policy.js` as `ROUTES: 'member'` and `ACCOUNT_ROUTES: 'index'`, and derive `userId` strictly from `req.identity.user.id` (never trusting any caller-supplied `userId`):

| Endpoint | Method | Behavior |
|---|---|---|
| `/api/hosted/ai-accounts` | `GET` | Returns the signed-in user's own connection status for **OpenAI / Codex**, **Anthropic / Claude**, **Antigravity (Google)**, **Meta Muse**, and optional **OpenRouter**, plus active OAuth flows for this user only. Returns `configured` booleans and masked hints (`sk-…1234`) only — **zero plaintext secrets**. |
| `/api/hosted/ai-accounts/api-key` | `POST` | Validates `provider` (`openai`, `anthropic`, `google`, `openrouter`) and `apiKey`, writes atomically (`0600`) to `DATA_DIR/hosted-users/<userId>/home/.pi/agent/auth.json`, and resets that user's v2 worker discovery cache. |
| `/api/hosted/ai-accounts/oauth/start` | `POST` | Starts the native subscription sign-in (`openai`/`codex`, `anthropic`/`claude`, `agy`, `muse`) strictly inside `hostedUserEnv(userId)`. Uses remote-friendly device-code or copy-paste code flows so sign-in works cleanly from a remote browser without requiring a localhost callback to the server. Returns `{ id, provider, status, url, userCode, instructions, takesCode }`. |
| `/api/hosted/ai-accounts/oauth/status` | `GET` | Polls an active sign-in flow (`?id=<flowId>`) or lists active flows for the signed-in user. Returns `404` if `flowId` belongs to another user. |
| `/api/hosted/ai-accounts/oauth/submit` | `POST` | Submits a pasted authorization code (`{ id, code }`) to the signed-in user's own active OAuth flow (Claude / Antigravity / Pi code flow). |
| `/api/hosted/ai-accounts/oauth/cancel` | `POST` | Cancels and terminates the signed-in user's own active OAuth process (`{ id }`). |
| `/api/hosted/ai-accounts/:provider` | `DELETE` | Cleanly removes the signed-in user's own stored API key and/or native subscription credential files for that provider (`openai`, `codex`, `anthropic`, `claude`, `google`, `agy`, `openrouter`, `muse`), never touching any other user or the Hub owner. |
| `/api/hosted/export` | `GET` | Generates a downloadable JSON archive (`chattering-hosted-export/v1`) of **only** the signed-in user's workspace files (bounded, symlink-safe) and own v2 conversations. **Never** includes credentials, tokens, or another user's data. |

---

## 5. Natural Bridge-Out UX (`hosted-hub-ui.js` + `hosted-hub.css`)

Inside Hosted App mode (`settingsState.hostedApp === true`):

1. **Settings → AI accounts** automatically mounts `HostedHubUI` instead of the owner-only machine AI pane.
2. **First-run auto-open (`solo-onboarding-ui.js`):** For newly signed-up hosted users with zero conversations, `SoloOnboardingUI.maybeAutoOpen()` delegates to `HostedHubUI.maybeAutoOpen()`, presenting a calm, dismissible **"Connect Your Subscriptions & Devices"** dialog.
3. **Section 1 — Your AI Subscriptions:** Four crisp cards (**OpenAI / Codex**, **Anthropic / Claude**, **Antigravity (Google)**, **Meta Muse**) with live **Connected ✓** badges, one-click native subscription sign-in (surfacing clickable login URL, copyable device code, and code input box right inline), inline API key entry, and clean Disconnect — plus a compact collapsible OpenRouter API key drawer.
4. **Section 2 — Take It Everywhere (Zero Lock-In):**
   - **On your phone:** Live scannable SVG QR code from `GET /api/team/mobile-qr` on a pure `#ffffff` quiet-zone, iPhone Safari PWA steps, and Android APK link/QR toggle.
   - **On your laptop (local files):** One-click **"Connect my laptop"** jumping directly to `Settings → compute nodes` (Remote Hands Desktop Companion pairing) plus the copyable `chattering companion --hub …` command.
   - **With your company or self-host:** One-click **"Add a Company Hub"** inline Hub switcher (save & jump to any `https://*.rockfrog.team` or self-hosted Hub) + one-click **"Export my workspace"** triggering `GET /api/hosted/export`.
5. **Universal Theme Parity:** Built strictly on `design/tokens.css` variables with dedicated `:root[data-theme="eink"]` / `:root[data-theme-mode="binary"]` 2px monochrome overrides so **Light**, **Dark**, and **Binary E-Ink** render cleanly with zero visual clutter or broken contrast.

---

## 6. Production Deployment (`deploy/hosted-app/`)

`deploy/hosted-app/` packages everything needed to launch `https://app.rockfrog.ai`:

- `Caddyfile`: Automatic TLS for `app.rockfrog.ai` + optional `preview.rockfrog.ai`, unbuffered SSE (`flush_interval -1`), WebSocket proxying, disabled stream timeouts for multi-minute agent runs, and strict security headers.
- `chattering-hosted.service`: Hardened systemd service (`User=chattering`, `UMask=0077`, `ProtectSystem=strict`, `ProtectHome=yes`, `NoNewPrivileges=yes`, `ReadWritePaths=/var/lib/chattering`).
- `.env.example`: Zero-secret template for Google/GitHub OAuth2 credentials, soft-launch waitlist controls, and vault keys.
- `README.md`: Step-by-step operator runbook for DNS, OAuth app registration, deployment, health checks, and hardening.
