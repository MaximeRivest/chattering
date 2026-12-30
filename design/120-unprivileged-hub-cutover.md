# 120 · Unprivileged Hub Deployment Mode & Cutover Guide

**Status:** Implemented (Wave 1 · Mission 1). Household/personal mode remains the default with zero breaking change; Unprivileged Hub mode is opt-in via `CHATTERING_UNPRIVILEGED_HUB=1` (or `settings.unprivilegedHub`).

**Builds on:** [design/105](105-own-accounts.md) (people on their own Linux accounts), [design/106](106-actors-and-the-unprivileged-hub.md) (actors & the disk ratchet), [design/108](108-every-agent-as-the-person.md) (every agent as the person), [design/72](72-team.md) (team permissions & isolation).

---

## 1. Security Model & Core Invariant

In **household mode**, the Chattering server runs as the owner's personal Linux user and therefore inherits the owner's filesystem permissions. Multi-user isolation for other household members relies on routing their operations through `chattering-as` + `account-host.js`, while owner-tier requests run in-process with the server's UID.

In **unprivileged-hub mode** (`CHATTERING_UNPRIVILEGED_HUB=1`), the Chattering hub runs as a dedicated, unprivileged Linux system user (conventionally `chattering`, UID `< 1000`, non-login shell, NOT a member of `chattering-people` or `wheel`):

1. **Zero access to user homes:** The `chattering` service user has filesystem access **only** to its own state root (`/var/lib/chattering`, or `CHATTERING_HUB_DIR`) and read-only ACL access to declared transcript dropboxes under `/var/lib/chattering/people/<account>/`. It cannot open any file under `/home/*`.
2. **Authorization is decoupled from OS execution:** `policy.isOwnerTier(identity)` grants hub administration (settings, user management, account linking, `/api/accounts/hub-status`, `/api/ai/*`), **never** hub filesystem rights. Every file, git, agent, notebook, and collaboration operation — including the owner's and admins' — executes through the requester's or path owner's isolated OS account actor (`actorOf(identity)` / `actorForPath(p)`).
3. **Fail-closed by construction:** In unprivileged-hub mode:
   - Any unlinked user (owner included) receives a fail-closed `blockedActor` (HTTP 403) on file, directory, project, agent, and collab operations instead of falling back to `localActor`.
   - `policy.checkRoute(..., { unprivilegedHub: true })` refuses desktop-host routes (`ACCOUNT_DESKTOP`: `/api/conversation/send`, `/api/conversation/act`, `/api/path/action`) and any non-admin route not in `ACCOUNT_ROUTES` even for owner-tier callers.
   - `CHATTERING_UNPRIVILEGED_HUB=1` locks `settings.unprivilegedHub = true` so the mode cannot be relaxed via `PUT /api/settings`.
   - Personal conversation sources (`~/.pi/agent/sessions`, `~/.claude/projects`, `~/.codex/sessions`, `~/.gemini/antigravity/conversations`, `~/.muse/sessions`) are not mounted; only `mirror` and linked `<harness>@<account>` sources under `PEOPLE_DIR` are scanned.

---

## 2. State Layout Under `CHATTERING_HUB_DIR`

Implemented in `platform.js` (`hubModeEnv`, `appDirs`, `hubAgentDir`, `functaiCallsDir`) and `server.js`:

| Path | Ownership / Mode | Contents |
|---|---|---|
| `/var/lib/chattering` | `chattering:chattering` `0750` (or `0755` if `runtime/` sits inside it) | Hub state root (`CHATTERING_HUB_DIR`, default `/var/lib/chattering` when `CHATTERING_UNPRIVILEGED_HUB=1`) |
| `/var/lib/chattering/config` | `chattering:chattering` `0700` | `settings.json`, `users.json`, `install-key.json`, `lan-token`, `tls/`, `themes/`, `pi-agent/` (`HUB_AGENT_DIR`) |
| `/var/lib/chattering/data` | `chattering:chattering` `0700` | `shares.json`, `share-secret`, `share-snapshots/`, `publications/`, `folder-moves.json`, `delegations/`, `voice-claims/`, `functai/calls/`, `frog-assistant/` |
| `/var/lib/chattering/cache` | `chattering:chattering` `0700` | `index.json`, `sessions/`, `search.db`, `usage.db`, `file-ledger.db`, `collab/`, `checkpoints/`, `tts/`, `briefings/`, `rat/plots/` |
| `/var/lib/chattering/notes` | `chattering:chattering` `0700` | Hub distilled notes, epics, project/area memory, `created-projects.json`, `access.json`, `vouches.jsonl` |
| `/var/lib/chattering/people` | `root:root` `0755` | Per-account transcript dropboxes `<account>/{pi,claude,codex,agy,muse}` owned by `<account>` with POSIX ACL `u:chattering:rX` |
| `/var/lib/chattering/runtime` | `chattering:chattering` `0755` | Published read-only Chattering runtime + `account-host.js` executed by user accounts (`SHARED_RUNTIME_DIR`) |

Environment precedence in `platform.appDirs(env)`:
1. Explicit per-directory overrides (`CHATTERING_CONFIG_DIR`, `CHATTERING_DATA_DIR`, `CHATTERING_CACHE_DIR`, `CHATTERING_NOTES_DIR`).
2. `CHATTERING_HUB_DIR` (or `/var/lib/chattering` when `CHATTERING_UNPRIVILEGED_HUB=1`).
3. Legacy / native household defaults (`~/.config/chattering`, `~/.local/share/chattering`, `~/.cache/chattering`, `~/notes/chattering`).

When `CHATTERING_HUB_DIR` or `CHATTERING_UNPRIVILEGED_HUB=1` is set, legacy `$HOME` migration (`legacy-homes.js`) is skipped, and the server writes **zero** files to `$HOME` (verified by booting `server.js` with a `chmod 0500` empty `$HOME` in `test/unprivileged-hub.test.js`).

---

## 3. Multiplayer Live Collaboration Under Account Isolation

Closed six confused-deputy and correctness gaps across `collab.js`, `account-host.js`, `account-files.js`, `shares.js`, and `server.js`:

1. **Canonical room keys & symlink refusal:** `collabUpgrade` checks `actor.io.lstat(abs)` (refusing symlinks with `403`), resolves canonical `real` via `editableFilePath(abs, '', actor)` (which now resolves `actor.io.realpath` and checks project boundaries against canonical `real` rather than raw `abs`), canonicalizes the Yjs room name to `'file:' + real`, and reads initial disk text with `O_NOFOLLOW` (`readFileNoFollow`).
2. **Delete-only edit attribution (`collab.js`):** `collab.js` now tracks `lastEditor` on **every** Yjs text mutation (inserts *and* deletes) and emits `ev.lastEditor` on `'change'`. Previously, delete-only edits did not update `contributors`, risking attribution to a prior editor or falling back to hub rights.
3. **Fail-closed writer actor (`collabWriterActor`):** Saves always run through the last editor's (or share creator's) OS account host (`docSaveAs` / `fileSaveAs` with `{ noFollow: true }`). Host errors or unlinked users in unprivileged-hub mode return a `blockedActor` and refuse the save — **never** silently falling back to `docSaveResponse`/`fileSaveResponse` with hub filesystem rights.
4. **Active-viewer `io` handoff (`watchCollabFile`):** Tracks `viewers: Map<conn, io>` instead of retaining only the first joiner's `io`. When the first user disconnects, polling seamlessly continues using remaining active viewers' `actor.io`, with `lstat` symlink checks and `readFileNoFollow` on every poll.
5. **POSIX ACL preservation on shared folders (`account-host.js`):** When overwriting a file owned by *another* account in a POSIX-ACL shared directory, `account-host.js` no longer calls `fsp.chmod(tmp, existing.mode & 0o7777)` (which overwrote the ACL mask and stripped write access from collaborators). Full mode preservation now runs only when `existing.uid === process.getuid()`.
6. **Actor-only shared links (`shares.js`):** Removed all direct `fs.promises` / `fs.watch` fallbacks in `shares.js`; `resolveShare` unconditionally returns `io: actor.io` (with `lstat` symlink refusal and `readFileNoFollow`).

---

## 4. Key-Proxy Credential Independence & Native Transcript Reading

Addresses [design/106](106-actors-and-the-unprivileged-hub.md) items #3 and #5:

- **Hub-owned credential store (`HUB_AGENT_DIR`):** Under `CHATTERING_HUB_DIR` / `CHATTERING_UNPRIVILEGED_HUB=1`, `PI_AGENT_DIR` defaults to `<hubDir>/config/pi-agent`. Team API keys and custom OpenAI-compatible servers configured via `/api/ai/*` live strictly inside the hub's own directory, completely independent of any person's `$HOME/.pi/agent`.
- **No direct `~/.claude` scraping:** In unprivileged-hub mode, `CLAUDE_CODE_CRED_FILE` is `null` and `keyproxy-worker.js` disables local `~/.claude` `EXTENSION_RESOLVERS`.
- **Optional single-holder OAuth delegation (`settings.keyProxyDelegateAccount`):** Rotating OAuth refresh tokens must have only **one** holder on disk (two holders invalidate each other on refresh). When an organization shares an owner's subscription through the key proxy in unprivileged-hub mode, `keyProxyDelegateAccount` names the single linked OS account whose host executes `auth.proxyProviders` and `auth.proxyToken` (`person-ops.js`). Only short-lived access tokens cross IPC into `keyproxy-worker.js` memory — refresh tokens never leave the owner's account and are never written to hub disk.
- **Native transcript reading:** All linked accounts (including owner in unprivileged mode) register `<harness>@<account>` sources under `PEOPLE_DIR` and read transcripts via `asDeclared` + `accounts.openOwned` (`O_NOFOLLOW` + UID check). Live terminal session discovery (`liveNewFile`) runs through `actorOfSource.op('agent.findNew')` (`O_NOFOLLOW`), and interrupted-run version checks (`agent-recovery.js` / `transcriptFileVersion`) use `statTranscript` (`asDeclared`) instead of direct `fs.statSync`.

---

## 5. Host-Pushed Watchers & Disk-Ratchet Reduction

- **Project file watching (`account-host.js`, `account-manager.js`, `person-ops.js`, `server.js`):** When a project path belongs to a linked account, `ensureProjectFileWatch` starts a watcher inside that account's host (`watch.start` / `watch.stop`) which uses `watch-ignore.js` and pushes `{ type: 'watch-change', root, rel }` events over IPC. Snapshots (`watch.snapshot`), file-ledger backfill (`project.walkFiles`), folder descriptions (`folder.describe`), directory creation (`fs.mkdir`), new document creation (`fs.writeNew`), and POSIX ACL inspection (`shares.inspect`) all execute through the owning actor.
- **`disk-ratchet` progress (locked in via `--update`, zero places raised):**
  - **Before (`2c70b83`):** 221 hub modules · **1,177** direct touches in **594** places · 92 marked `hub-own`
  - **After (`startup/m1-unprivileged-hub`):** 222 hub modules · **868** direct touches in **489** places · 343 marked `hub-own`
  - **Delta:** **−309 direct touches (−26.3%)**, **−105 places**, 107 places reduced.

---

## 6. Readiness Probe (`unprivileged-hub.js`)

Inspect readiness before or after cutover via:
- **HTTP (owner-tier only, classified in `policy.js`):** `GET /api/accounts/hub-status`
- **CLI:** `node scripts/hub-status.js` (or `--json` for CI / NixOS activation checks; exits `0` when ready, `1` when blockers remain)
- **JS API:** `require('./accounts.js').unprivilegedHubStatus(opts)`

Checks evaluated:
1. `platform` — Linux host required for OS account isolation.
2. `service-account` — Dedicated non-root service user not in `chattering-people` or `wheel`.
3. `mediator` — `sudo` and root-owned, non-world-writable `chattering-as` present.
4. `hub-dirs` — All state directories (`config`, `data`, `cache`, `notes`, `people`, `runtime`) live outside `/home/*` and are accessible to the service user.
5. `runtime-node` — Node.js executable is outside user homes and world-readable/executable (`005`).
6. `owner-account` — Owner and every active non-guest member are linked to ready isolated OS accounts distinct from the service user.
7. `credentials` — Hub `PI_AGENT_DIR` lives outside user homes; if `keyProxyDelegateAccount` is set, that account is linked and ready.
8. `personal-sources` — No personal `$HOME` transcript sources are mounted.
9. `cgroups` — Per-account systemd user-slice resource caps (warning if unavailable).

---

## 7. Operator Cutover Procedure & Rollback Plan

### 7.1 Host Provisioning (Linux / NixOS example)

1. Create dedicated system user & group `chattering` (`isSystemUser = true`, `home = "/var/lib/chattering"`, `shell = "/sbin/nologin"`). Do **not** add `chattering` to `chattering-people` or `wheel`.
2. Add every human user (including the owner!) to group `chattering-people`.
3. Provision directories via `systemd.tmpfiles.rules`:
   - `d /var/lib/chattering 0755 chattering chattering -`
   - `d /var/lib/chattering/config 0700 chattering chattering -`
   - `d /var/lib/chattering/data 0700 chattering chattering -`
   - `d /var/lib/chattering/cache 0700 chattering chattering -`
   - `d /var/lib/chattering/notes 0700 chattering chattering -`
   - `d /var/lib/chattering/runtime 0755 chattering chattering -`
   - `d /var/lib/chattering/people 0755 root root -`
4. Configure `/etc/sudoers.d/chattering`:
   ```sudoers
   Defaults:chattering closefrom_override, !requiretty
   chattering ALL=(%chattering-people) NOPASSWD: /path/to/chattering-as *
   ```
5. Set environment on `chattering.service`:
   ```ini
   User=chattering
   Group=chattering
   Environment=CHATTERING_UNPRIVILEGED_HUB=1
   Environment=CHATTERING_HUB_DIR=/var/lib/chattering
   Environment=CHATTERING_PEOPLE_DIR=/var/lib/chattering/people
   Environment=CHATTERING_RUNTIME_DIR=/var/lib/chattering/runtime
   Environment=CHATTERING_NODE=/nix/store/.../bin/node
   ```

### 7.2 Staged Cutover & Verification

1. **Copy (never move) hub state** from the owner's `~/.config/chattering`, `~/.local/share/chattering`, `~/.cache/chattering`, and `~/notes/chattering` into `/var/lib/chattering/{config,data,cache,notes}` and `chown -R chattering:chattering`. Keep the original copies intact for rollback.
2. **Start a staging instance** on an alternate port (e.g. `PORT=7434`) as user `chattering` with `CHATTERING_UNPRIVILEGED_HUB=1`.
3. **Link the owner account** in `Settings → People` (and configure either hub-owned API keys in `/api/ai` or `keyProxyDelegateAccount` if sharing an OAuth subscription).
4. **Verify readiness:** `curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:7434/api/accounts/hub-status` must report `"ready": true` and `"blockers": []`.
5. **Smoke-test** file open/save, multiplayer `.md` collab, git diff/history, and agent turns as both owner and a second member, confirming `/home/*` remains `0700` and unreadable by `chattering`.
6. **Switch production traffic** to the `chattering` systemd unit.

### 7.3 Rollback Plan

Because the original household directories under `~owner/` are untouched during cutover and household mode remains 100% supported by the same codebase:
1. Stop the unprivileged `chattering.service` unit.
2. Re-enable and start the previous user-level household unit (without `CHATTERING_UNPRIVILEGED_HUB=1`).
3. Keep the old unit and pre-cutover state for at least one week before archiving.

---

## 8. Explicit Trade-Offs & Remaining Gaps (for Wave 2 & Wave 3)

| Item | Trade-off / Current Status | Next Step |
|---|---|---|
| **Desktop actions (`design/106` #6)** | Refused cleanly (`403`) in unprivileged-hub mode (`ACCOUNT_DESKTOP` + `sendGitFileFeedback`). Avoids ambient `WAYLAND_DISPLAY` / X11 / audio device privilege exposure on a multi-tenant server. | If single-host workstation users later want desktop launch from an unprivileged hub, route through an explicit per-user Wayland/DBus opt-in in `chattering-as` (or Mission 5 Remote Hands companion). |
| **Non-Linux hosts (macOS / Windows)** | Unprivileged-hub OS account isolation requires Linux (`sudo` + `chattering-as` + POSIX ACLs + systemd slices). macOS/Windows stay in household mode. | `unprivilegedHubStatus()` flags non-Linux as a clear blocker. |
| **Remaining `disk-ratchet` touches (868 across 489 places)** | Mostly household-mode fallbacks (never reached in unprivileged mode because `actorOf` / `policy.checkRoute` fail closed), sandbox/PTY/checkpoint internals, and helper modules (`claude-accounts.js`, `file-ops.js`, `processes.js`). | Wave 3 (Mission 8) security review will audit remaining modules and further tighten household fallbacks. |
| **v2 Hands & SSO auto-provisioning** | `server.js` already passes `identity` / `principal` to v2 bridge; unprivileged-hub mode requires each SSO-provisioned user to be mapped to a Linux account (or cloud compute workspace in Mission 4). | Wave 2 (Mission 2 SSO auto-provisioning & Mission 3 Company AI Gateway) should wire automatic account linking and replace `keyProxyDelegateAccount` with centralized gateway credentials. |
| **Sandboxed CI / `PR_SET_NO_NEW_PRIVS`** | Real second-account `sudo` tests skip gracefully when the test runner inherits `NoNewPrivs=1`. | Run `test/accounts-e2e.test.js` and `test/unprivileged-hub.test.js` on a staging Linux host with `chattering-test` sudoers enabled during deployment verification. |
