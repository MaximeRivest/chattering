# 131 · 60-Second Solo First-Run Wizard & Safe One-Click Harness Installer

**Status:** Implemented (Wave 1 · Mission R1)
**Builds on:** [design/73](73-connect-your-ai.md) (Connect Your AI), [design/75](75-first-open-welcome.md) (First-Open Welcome), [design/85](85-anywhere.md) (Chattering Anywhere Phone Pairing), [design/87](87-any-harness.md) (Any-Harness Execution), [design/106](106-actors-and-the-unprivileged-hub.md) (Actors & Disk Ratchet).

---

## 1. Problem & Goal

A solo user installing Chattering for the first time should go from opening the app to sending their first productive message — in a real project folder, with an AI account connected, optional coding harnesses installed, and optional phone pairing ready — in **under 60 seconds**, without ever opening a terminal, typing `sudo npm install -g`, or hunting across multiple Settings panes.

At the same time:
- **Existing users must never be disrupted.** Anyone who already has conversations, projects, or a prior installation automatically skips the wizard and keeps their existing workspace untouched.
- **No arbitrary package or shell execution.** Installing coding harnesses from the browser must be strictly bounded to a static allowlist, executed without a shell, confined to a Chattering-managed user-writable directory, and restricted exclusively to the machine owner/admin tier.
- **Immediate availability.** Installing `claude` or `codex` must make the harness discoverable and runnable in Chattering v2 immediately — no machine reboot, no server restart, no manual `PATH` edits.

---

## 2. UX Architecture: 4-Step Solo First-Run Wizard

Implemented in [`solo-onboarding-ui.js`](../solo-onboarding-ui.js) and [`solo-onboarding.css`](../solo-onboarding.css).

### Auto-Open & Non-Destructive Skip Rules

The wizard (`window.SoloOnboardingUI`) evaluates auto-open only after both `/api/settings` and `/api/sessions` have loaded:

1. **Owner-only:** Never auto-opens for members or guests (`settingsState.canEditSettings === true` required).
2. **Respects completion:** Skipped whenever `settings.soloOnboardingDone === true` or `settings.welcome.doneAt` is already populated (including all upgrades migrated from prior installs via `settings.js`).
3. **Auto-skipped for existing workspaces:** Skipped whenever the installation already has any indexed conversations or registered projects.
4. **Dismissible anytime:** Closing via `✕`, `Skip setup`, or `Escape` cancels any unused phone-pairing token and persists `settings.soloOnboardingDone = true` via `POST /api/settings/solo-onboarding`.
5. **Re-openable anytime:** Exposed in **Settings → AI accounts** and **Settings → agents** ("Run 60-second setup wizard"), as well as `?onboarding=1`.

### The 4 Steps

1. **Step 1 — Pick a starter folder**
   - Defaults cleanly to creating a starter folder (`~/Projects/getting-started` with Git version history enabled, automatically creating `~/Projects` via the requester's actor if absent).
   - Toggle to **Use an existing folder** with Chattering's `FolderPicker` search/autocomplete (`/api/fs/folders`).
   - Optional **Skip for now** path for users who want an immediate loose conversation.

2. **Step 2 — Connect your first AI account & harnesses**
   - **AI Account status card:** Shows a live **"Connected ✓"** indicator with active provider & default model (reacting live to `ai-connect-changed` and `/api/ai`), a collapsible inline `AiConnect` quick-connect panel (Claude / ChatGPT OAuth, API keys, local Ollama/LM Studio), and a direct link into **Settings → AI accounts**.
   - **One-Click Harness Installer cards:** Reusable component also mounted inside **Settings → AI accounts** and **Settings → agents**:
     - **Pi** — Bundled with Chattering (`Bundled · Ready ✓`, instant version display).
     - **Claude Code** (`@anthropic-ai/claude-code`) — One-click **Install** into Chattering's managed prefix with live phase/progress indicator and collapsible output log.
     - **Codex** (`@openai/codex`) — Same zero-sudo one-click install.
     - **Antigravity (`agy`) & Muse Code (`muse`)** — Live installed/missing detection with clear official install guidance and documentation links.

3. **Step 3 — Pair your phone (optional)**
   - Lazily invokes the existing **Chattering Anywhere** endpoints (`GET /api/anywhere`, `POST /api/anywhere/pair`, `GET /api/anywhere/pairing?id=...`, `POST /api/anywhere/cancel`) only when the user enters Step 3.
   - Displays the real live single-use **QR code SVG** on a forced white quiet-zone frame (guaranteed scannable in Dark, Light, and Binary E-Ink), live countdown timer, paired-device confirmation, toggleable **Android APK QR**, copyable one-time pairing link, clear **iPhone PWA** ("Share → Add to Home Screen") + **Android APK** guidance, and a prominent **"Skip for now"** button.
   - Cancels any unredeemed pairing code automatically if the user leaves Step 3 or dismisses the wizard.

4. **Step 4 — Start your first chat**
   - Summarizes the chosen starter folder, AI connection status, installed harnesses, and phone pairing state.
   - Optional one-click starter prompt chips or blank composer.
   - Primary CTA **"Start your first chat"** persists `soloOnboardingDone: true` (and stamps `welcome.doneAt` so no redundant welcome screen appears), closes the wizard, and opens a fresh conversation directly inside the chosen folder (via `showV2Chat` in v2 or `startDraftIn` in Classic fallback).

### Theme & Accessibility Parity

- Built exclusively on Chattering's semantic design tokens (`design/tokens.css`), giving native visual parity across **Rockfrog Light**, **Rockfrog Dark**, **Light**, **Dark**, and **Binary E-Ink** (`:root[data-theme="eink"]`, `:root[data-theme-mode="binary"]`).
- Binary E-Ink enforces high-contrast `2px solid var(--text)` frames, inverted primary buttons (`background: var(--text); color: var(--bg)`), zero gradients/shadows, and zero animations (`[data-theme-motion="none"]`).
- QR code containers always retain a pure `#ffffff` background with solid `#000000` modules and quiet zone regardless of theme.
- Full keyboard accessibility (`Escape` to close, `aria-live="polite"` status regions, proper step `aria-current="step"` semantics).

---

## 3. Security Architecture: Safe One-Click Harness Installer

Implemented in [`harness-installer.js`](../harness-installer.js).

### 3.1 Static Allowlist (Zero Arbitrary Packages)

Only five harness identifiers exist in the catalog, and only two are npm-installable:

| ID | Display Name | Installability | Exact Package | Binary |
|---|---|---|---|---|
| `pi` | Pi | `bundled` | `@earendil-works/pi-coding-agent` | `pi` |
| `claude` | Claude Code | `npm-managed` | `@anthropic-ai/claude-code` | `claude` |
| `codex` | Codex | `npm-managed` | `@openai/codex` | `codex` |
| `agy` | Antigravity | `manual` | — | `agy` |
| `muse` | Muse Code | `manual` | — | `muse` |

Input validation (`validateHarnessId`):
- Rejects non-strings, empty strings, uppercase/punctuation/shell metacharacters/path traversal via strict regex `/^[a-z]{2,16}$/` and own-property catalog lookup.
- `POST /api/harnesses/install` rejects unknown IDs, shell metacharacters, `bundled`, and `manual` entries with HTTP `400`.

### 3.2 Zero Shell Execution & Zero Sudo

- Managed prefix: `<DATA_DIR>/harnesses` (bin directory: `<DATA_DIR>/harnesses/node_modules/.bin`).
- Every install runs strictly via Node's `execFile(npmBin, ['install', '--prefix', managedPrefix, '--no-audit', '--no-fund', '--no-save', entry.packageName], { shell: false, ... })` — **never `shell: true`**, never command-string interpolation, never `sudo`, never modifying global system directories.
- On Windows (where `npm` is a `.cmd` shim), `harness-installer.js` resolves `npm-cli.js` beside Node and invokes `execFile(process.execPath, [npmCliJs, ...args], { shell: false })` so shell execution is avoided cross-platform.
- A minimal `{ "name": "chattering-managed-harnesses", "private": true }` `package.json` is ensured in `<DATA_DIR>/harnesses` before installing so npm never walks upward into parent directories.

### 3.3 Concurrency, Serialization & Idempotency

- **Idempotent detection:** If a harness is already detected (system PATH, env override, or managed prefix) and `force !== true`, `POST /api/harnesses/install` returns `200` with `{ ok: true, alreadyInstalled: true, ... }` without modifying disk or spawning npm.
- **Deduplication:** Calling `POST /api/harnesses/install` while an install for that harness is already running returns `202` with the existing active job rather than spawning a second install.
- **Serialized npm queue:** Installs targeting `<DATA_DIR>/harnesses` run through a single serial queue so installing `claude` and `codex` back-to-back never races on the shared `node_modules` tree.
- **Bounded output & timeout:** `stdout`/`stderr` chunks are ANSI-stripped, split into lines, capped at the last 40 lines, and guarded by a 5-minute timeout.

### 3.4 Owner-Only RBAC & Disk-Ratchet Compliance

- All new routes are classified strictly as `'owner'` in [`policy.js`](../policy.js) (enforced both by `policy.checkRoute` and in-handler `canManageUsers` checks):
  - `GET /api/harnesses/catalog` → `'owner'` (members/guests receive `403`)
  - `POST /api/harnesses/install` → `'owner'` (members/guests receive `403`)
  - `POST /api/settings/solo-onboarding` → `'owner'` (members/guests receive `403`)
- Live progress SSE event `harnesses` is classified in `policy.js` `EVENTS` as owner-only (`() => () => false`), so non-owners never receive installer events.
- All filesystem and subprocess calls in `harness-installer.js` operate exclusively on Chattering's hub-managed prefix (`DATA_DIR/harnesses`) or probe CLI `--version` and are explicitly annotated `// hub-own: ...` per `design/106`. `harness-installer.js` does not `require()` any `v2/hands/*` module, keeping `test/disk-ratchet-baseline.json` completely unchanged.

### 3.5 Immediate Discovery Wiring (No Restart Required)

- [`v2/hands/sandbox.js`](../v2/hands/sandbox.js) exports `managedHarnessBinDirs(env)` and `withManagedHarnessPath(env)`, dynamically resolving `CHATTERING_HARNESS_BIN_DIR` and `<appDirs(env).data>/harnesses/node_modules/.bin` (plus `harnesses/bin`).
- [`v2/hands/adapters/registry.js`](../v2/hands/adapters/registry.js) enriches `env` via `withManagedHarnessPath(env)` on every `discoverAll()` call.
- [`v2/hands/adapters/claude.js`](../v2/hands/adapters/claude.js) and [`v2/hands/adapters/codex.js`](../v2/hands/adapters/codex.js) include managed bin candidates directly in `findClaude()` / `findCodex()`, so both discovery and `runTurn()` find newly installed harnesses immediately inside already-running Hands workers.
- `server.js` `agentEnv()` propagates `CHATTERING_DATA_DIR` and prepends the managed bin directory when present; on install completion, `harness-installer.js` invokes `v2BridgeInstance.invalidateDiscovery(null)` and broadcasts `{ type: 'harnesses', harness, status: 'done' }` so all connected v2 composers and settings panes refresh live.

---

## 4. Explicit Trade-Offs

1. **Trust boundary for npm packages:** One-click installs fetch `@anthropic-ai/claude-code` and `@openai/codex` from the host's configured npm registry (default `registry.npmjs.org`) using the host's installed `npm`. Air-gapped or enterprise deployments with private registries inherit standard `npm_config_registry` settings; users who prefer OS package managers (Homebrew, Nix, winget) keep full system-PATH precedence when already installed.
2. **Shared hub prefix vs per-OS-user prefixes:** Managed harnesses install into `<DATA_DIR>/harnesses` as the hub owner. On multi-account Linux servers (`design/105`), other OS accounts still use system-installed or their own user-PATH CLIs unless the managed bin directory is readable by them.
3. **Coexistence with Classic Welcome (`welcome.js`):** Rather than deleting `welcome.js` and breaking existing first-minutes flows/tests (`design/73`, `design/75`), the 4-step Solo Wizard overlays fresh empty installs and stamps both `soloOnboardingDone` and `welcome.doneAt` on completion so users never encounter two consecutive welcome screens.
