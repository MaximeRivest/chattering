# 135 · Zero-Terminal Native Desktop Companion Installers & One-Click Download UI

**Status:** Implemented.
**Builds on:** [design/71](71-downloads.md) (Self-contained Downloads & Installers), [design/73](73-first-minutes.md) (Zero-Friction First Minutes), [design/106](106-actors-and-the-unprivileged-hub.md) (Unprivileged Hub & Disk-Ratchet), [design/122](122-remote-hands-bridge.md) (Remote Hands Bridge), [design/133](133-desktop-companion-and-mobile-qr.md) (Desktop Companion & Mobile QR), [design/134](134-hosted-rockfrog-app.md) (Hosted `chattering.rockfrog.ai` Mode).

---

## 1. Problem & Goal

`design/133` built the loopback Desktop Companion (`companion/desktop-companion.js` + `companion/ui.html`), eliminating CLI flags once launched. One major adoption barrier remained: **normal people still had to open a terminal and install Node.js just to run `chattering companion`**.

This design makes connecting a Mac, Windows, or Linux computer to `https://chattering.rockfrog.ai` — or any self-hosted company Hub — **Spotify/Slack-simple**:

1. **One-click OS-auto-detected download UI inside Chattering:** In `chattering.rockfrog.ai` (`hosted-hub-ui.js`), **Settings → compute nodes** (`v2/ui/remote-nodes-ui.js`), and **Settings → team** (`team-setup-ui.js`), users see a prominent **"Download Chattering Companion for Mac / Windows / Linux"** button plus an **"Already installed? Open Companion"** (`chattering-companion://connect?hub=...`) link. Zero terminal commands are shown by default — CLI instructions stay collapsed inside a `<details>` (*"For developers: run via CLI"*).
2. **Zero-prerequisite, double-clickable native bundles:** Every installer bundles its own pinned Node.js runtime (`.node-version`) alongside only the minimal companion + Remote Hands worker code (~2 MB JS/HTML/icons + Node binary — no Hub server, no Pi `runtime/node_modules`, no `rat`, no vendored document editors).
3. **Zero-terminal launch & `chattering-companion://` deep links:** Double-clicking **Chattering Companion** silently boots `companion/desktop-companion.js`, automatically opens the local loopback UI (`http://127.0.0.1:17433`) pre-filled with `https://chattering.rockfrog.ai` (or a pre-seeded `companion-defaults.json` / validated deep-link Hub URL), and enforces a **single-instance lock** so subsequent opens or protocol clicks wake the existing daemon instead of spawning duplicates.

---

## 2. Lightweight Bundled-Node Packaging Architecture

### 2.1 Minimal Dependency Closure (`scripts/build-companion.js`)

Rather than shipping the full Chattering Hub (~320 MB unpacked with `server.js`, `app.html`, Pi SDK `runtime/node_modules`, `rat`, and vendored browser editors), `scripts/build-companion.js` builds a dedicated **Chattering Companion** payload:

- **Automatic AST closure (`vendor/acorn/8.19.0/acorn.js`):** Traces every transitive local `require()` starting from:
  - `companion/desktop-companion.js`
  - `chattering-node.js`
  - `v2/hands/worker.js`
  - `harness/agy-ask-hook.js`, `harness/agy-live-hook.js`, `harness/agy-mode-hook.js`
- **Explicit runtime assets:** `companion/ui.html`, `package.json`, `LICENSE`, `icons/` (`icon-512.png`, `chattering.ico`, `favicon.svg`), and lightweight top-level `extensions/*.ts` files used by the Pi adapter.
- **Hard anti-bloat guard:** `computeCompanionManifest()` refuses to build if any Hub-only file (`server.js`, `app.html`, `sw.js`, `runtime/node_modules/`, `vendor/mrmd-document/`) ever enters the closure.
- **Zero external npm install step:** The entire companion + Remote Hands worker stack uses only built-in Node.js modules and vendored Acorn (~70 files, ~2 MB uncompressed before adding the bundled Node binary).
- **Pre-seeded `companion-defaults.json`:** Placed right at the bundle root (`{"hubUrl": "https://chattering.rockfrog.ai", "openBrowser": true}`). Self-hosted IT teams can drop their own `companion-defaults.json` (`{"hubUrl": "https://chattering.acme.com"}`) beside the binary without rebuilding.

### 2.2 Per-OS Native Packaging

| Target | Output Artifact | Launcher & Zero-Terminal Mechanism | `chattering-companion://` Registration |
|---|---|---|---|
| **macOS** (`arm64`, `x64`) | `Chattering-Companion-mac-<arch>.dmg` | `Chattering Companion.app` with `LSUIElement=true`, multi-size frog `.icns`, bundled `Contents/Resources/app/runtime/node/bin/node`, and native Objective-C Cocoa launcher (`install/macos/ChatteringCompanion.m`, compiled with `clang -fobjc-arc -framework Cocoa`). | `Info.plist` `CFBundleURLTypes` (`chattering-companion`) + `application:openURLs:` / `kAEGetURL` Apple Event handler in `ChatteringCompanion.m`. |
| **Windows** (`x64`) | `Chattering-Companion-win-x64.exe` | Per-user Inno Setup 6 (`install/windows/companion.iss`, `PrivilegesRequired=lowest`, zero UAC prompt) + windowed `Chattering Companion.exe` (PE subsystem flipped from CUI `3` to GUI `2` via `scripts/pe-windowed.js`, zero black console popup) invoking `install/windows/companion-open.js`. | Per-user registry `HKCU\Software\Classes\chattering-companion` (`URL Protocol=""`, `shell\open\command` → `Chattering Companion.exe companion-open.js "%1"`), removed cleanly on uninstall. |
| **Linux** (`x64`, `arm64`) | `Chattering-Companion-linux-<arch>.tar.gz` | Bundled `runtime/node/bin/node`, executable `chattering-companion` launcher, `chattering-companion.desktop` (`Terminal=false`), and per-user `install-companion.sh` installing into `${XDG_DATA_HOME:-~/.local/share}/chattering-companion` + `~/.local/bin/chattering-companion`. | `~/.local/share/applications/chattering-companion.desktop` with `MimeType=x-scheme-handler/chattering-companion;` + best-effort `xdg-mime default` & `update-desktop-database`. |

#### Explicit macOS Trade-Off: Native Objective-C Wrapper vs. Shell Script

On macOS, Launch Services delivers custom URL schemes (`chattering-companion://connect?hub=...`) exclusively via **Apple Events** (`application:openURLs:` / `kAEGetURL`) — **never** via POSIX `argv[1]`. A shell script in `Contents/MacOS/` would silently drop every `chattering-companion://` deep link. Compiling the ~180-line `install/macos/ChatteringCompanion.m` using Apple's built-in `clang` on macOS CI runners solves this natively with zero external SDKs and gives native `NSAlert` error dialogs if startup fails. (`install/macos/ChatteringCompanion.sh` remains as a clean POSIX fallback only if `clang` is unavailable during non-macOS inspection.)

Additionally, `Chattering Companion.app` places the unpacked bundle directly under `Contents/Resources/app/` rather than unpacking a nested tarball on first run: first launch is instantaneous (<0.5 s), uninstall is a standard drag-to-Trash, and the bundle structure is immediately compatible with future Apple `codesign` + `notarytool` notarization.

---

## 3. Single-Instance Lock & Live Focus Hand-Off

When `companion/desktop-companion.js` starts (via `runCli()`):

1. It resolves `companion-instance.json` beside `remote-node.json` (`defaultLockPath(configPath)`).
2. `probeRunningInstance(lockPath)` checks PID liveness (`process.kill(pid, 0)`) and sends a short-timeout loopback `GET http://127.0.0.1:<port>/api/ping` verifying `ok === true && app === 'chattering-companion' && pid === lock.pid && port === lock.port`.
3. If an existing companion instance is alive:
   - If the new launch carried a validated `--hub` or `chattering-companion://connect?hub=...` URL, it calls `POST http://127.0.0.1:<port>/api/focus` authenticated with the `0600` local-user-only `X-Companion-Focus-Token` stored in `companion-instance.json`.
   - Unless `--no-browser` was passed, it opens the existing companion's local URL (`http://127.0.0.1:<port>`) in the browser and exits cleanly (`0`) without spawning a duplicate daemon.
4. If the lock file is stale (process crashed or port no longer belongs to this PID), the stale lock is removed atomically and a fresh companion starts, writing a new `0600` `companion-instance.json` containing `{ pid, port, url, focusToken, configPath, version, startedAt }`.
5. In `companion/ui.html`, when `/api/status` reports an incremented `focusSeq`:
   - If unpaired, the Hub URL field updates smoothly with a calm confirmation banner asking the user to review folders and click **Connect Laptop**.
   - If already paired to a *different* Hub, a non-destructive notice informs the user without disconnecting or overwriting credentials.

---

## 4. `chattering-companion://` Deep-Link Security Model

| Threat | Attack Vector | Defense |
|---|---|---|
| **XSS / protocol confusion** | `chattering-companion://connect?hub=javascript:alert(1)` or `file:///etc/passwd` or `data:text/html,...` | `parseCompanionDeepLink()` validates `hub` strictly through `normalizeHubUrl()`. Only `https://` (or `http://` for loopback `127.0.0.1`/`localhost`/`[::1]`) is accepted. |
| **Plaintext MitM downgrade** | `chattering-companion://connect?hub=http://evil.com` | Rejected with `INSECURE_TRANSPORT` before touching UI state or network. |
| **Credential smuggling** | `chattering-companion://connect?hub=https://user:pass@acme.rockfrog.team` | Rejected with `INVALID_HUB_URL` (`parsed.username \|\| parsed.password`). |
| **Cloud metadata SSRF** | `chattering-companion://connect?hub=http://169.254.169.254/latest/meta-data/`, `http://[::ffff:169.254.169.254]/`, `https://metadata.google.internal`, `http://[fd00:ec2::254]/` | Rejected with `BLOCKED_HOST` via `isBlockedMetadataHost()`. Protocol-relative `//evil.com` is also rejected. |
| **Silent / one-click takeover** | Malicious link tries to auto-pair or switch an already-paired laptop to an attacker's Hub | Deep links **NEVER** initiate pairing, **NEVER** auto-approve, and **NEVER** modify `remote-node.json`. They only pre-fill the Hub URL input for explicit human confirmation. |
| **Windows `"%1"` flag injection** | Malicious protocol URI attempts to append `--config=C:\evil` | `install/windows/companion-open.js` and `ChatteringCompanion.m` only accept URIs starting with `chattering-companion:` and forward them as a single `--deep-link=<uri>` argument (no shell interpolation). |
| **Untrusted browser tab spoofing** | Attacker page opens `http://127.0.0.1:17433/?hub=https://evil.com` | `ui.html` ignores untrusted query parameters; Hub pre-fill comes strictly from server-side `/api/status` populated via CLI args, `companion-defaults.json`, or `0600` `X-Companion-Focus-Token` IPC. |

---

## 5. GitHub Releases Asset Contract & Rolling `companion-latest` Tag

`.github/workflows/companion-release.yml` builds all targets on `companion-v*` tags (or manual `workflow_dispatch`) and publishes deterministic, versionless filenames:

- `Chattering-Companion-mac-arm64.dmg` (+ `.sha256`)
- `Chattering-Companion-mac-x64.dmg` (+ `.sha256`)
- `Chattering-Companion-win-x64.exe` (+ `.sha256`)
- `Chattering-Companion-linux-x64.tar.gz` (+ `.sha256`)
- `Chattering-Companion-linux-arm64.tar.gz` (+ `.sha256`)
- `SHA256SUMS`

### Explicit Release-Channel Trade-Off

Because `MaximeRivest/chattering` publishes multiple independent release tracks (`v*` for full Chattering, `android` for the signed APK, and `companion-v*` for the Companion), pointing the UI at GitHub's `/releases/latest/download/...` would **404** as soon as the next full `v*` release shipped.

Instead, `.github/workflows/companion-release.yml` publishes:
1. The immutable versioned tag `companion-v<version>` (`--latest=false`) for reproducible pinning and rollback.
2. A rolling `companion-latest` release (`--latest=false`, `--clobber`) holding the exact deterministic filenames above, mirroring how the `android` release tag already works.

Default download base URL:
```text
https://github.com/MaximeRivest/chattering/releases/download/companion-latest
```

Operators hosting their own mirror, CDN (`https://downloads.rockfrog.ai/companion`), or air-gapped intranet bucket override this with a single environment variable:
```bash
CHATTERING_COMPANION_DOWNLOAD_BASE=https://downloads.yourcompany.com/chattering-companion
```
Both `GET /api/settings` (`companionDownloadBase`) and `GET /api/team/mobile-qr` (`companion.downloadBase`, `companion.downloads`, `companion.deepLink`) reflect the override immediately with zero Hub disk-ratchet impact.

---

## 6. Code Signing, Gatekeeper & SmartScreen (Honest Status)

**Current status: unsigned.** Rockfrog does not yet have an Apple Developer ID certificate / notarization account or a Windows EV / Azure Trusted Signing certificate configured in GitHub Actions secrets.

What a first-time user sees until signing secrets are provisioned:
- **macOS (Gatekeeper):** Opening `Chattering Companion.app` downloaded via a browser triggers Gatekeeper's unidentified developer prompt. Users control-click (right-click) → **Open** (or **System Settings → Privacy & Security → Open Anyway**) once; every subsequent open and `chattering-companion://` deep link runs with no warning.
- **Windows (SmartScreen):** Running `Chattering-Companion-win-x64.exe` downloaded from the web may show *"Windows protected your PC"*. Users click **More info → Run anyway** once. Once installed, the per-user shortcuts and `chattering-companion://` handler run silently with zero console popup. Note that `scripts/pe-windowed.js` intentionally strips Node.js's upstream Authenticode signature from `Chattering Companion.exe` after patching the PE subsystem header so Windows never sees a tampered signature.
- **Linux:** No OS warning; users extract the `.tar.gz` and run `./install-companion.sh` (or double-click `chattering-companion`).

**Signing-ready layout:** Both the macOS `.app` bundle (`Contents/Resources/app/` with no hidden nested tarballs) and the Windows Inno Setup script (`SignTool` ready) can adopt `codesign --options runtime` + `xcrun notarytool submit` and `signtool.exe` in `.github/workflows/companion-release.yml` as soon as signing secrets are added — with zero structural changes to the installers or download URLs.

---

## 7. Verification

Covered by `test/companion-installer.test.js` alongside `test/desktop-companion-and-qr.test.js`, `test/hosted-app.test.js`, `test/policy.test.js`, and `test/disk-ratchet.test.js`:
1. `parseCompanionLaunchArgs()` & `parseCompanionDeepLink()` valid parsing (`--hub`, `--deep-link`, `chattering-companion://connect?hub=...`, invite-secret stripping, loopback dev) and security rejection (`javascript:`, `file:`, `data:`, `http://evil.com`, embedded credentials, metadata IPs `169.254.169.254` / `metadata.google.internal` / `[::ffff:169.254.169.254]` / `[fd00:ec2::254]`, protocol-relative `//evil.com`, unknown action).
2. `companion-defaults.json` resolution & fallback to `https://chattering.rockfrog.ai`.
3. Single-instance lock & live `/api/focus` hand-off: second `runCli()` detects running instance port cleanly, updates unpaired pre-filled Hub URL without spawning a duplicate, re-opens existing local UI URL, and never auto-approves; stale PID locks are recovered automatically.
4. `scripts/build-companion.js --dry-run` (all 3 targets: macOS `Info.plist`, Windows asset contract, Linux `.desktop` / launcher) + real Linux staging smoke test (`--stage-only`) verifying the staged bundle boots `companion/desktop-companion.js` AND `v2/hands/worker.js` cleanly in an isolated temp directory with zero missing `require()`s and zero Hub server bloat (`server.js` absent).
5. `companion/ui.html` inline `<script>` validated via `node:vm` `vm.Script`.
6. One-click OS-detected Download UI (`companion-download-ui.js`, `hosted-hub-ui.js`, `team-setup-ui.js`, `v2/ui/remote-nodes-ui.js`) verified across macOS/Windows/Linux user agents, `CHATTERING_COMPANION_DOWNLOAD_BASE` overrides, collapsed `<details>` CLI toggle, and real Chromium Light/Dark/Binary E-Ink rendering.
