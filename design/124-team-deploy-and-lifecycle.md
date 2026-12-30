# 124 · 15-Minute Team Server Deployment, SSO Auto-Provisioning, Instant Offboarding & Team Audit Trail

**Status:** Implemented (Wave 2 · Mission 2).
**Builds on:** [design/72](72-team.md) (OIDC sign-in, per-person walls, monthly budgets), [design/120](120-unprivileged-hub-cutover.md) (Unprivileged Hub), [design/121](121-cloud-project-environments.md) (Cloud Project Environments), [design/122](122-remote-hands-bridge.md) (Networked Remote Hands Bridge), [design/123](123-pluggable-ai-services.md) (Pluggable AI Services).

---

## 1. Problem & Goal

Wave 1 established Chattering's multi-tenant security and compute pillars (Unprivileged Hub, Cloud Project Environments, Remote Hands Bridge, and Day-1 Cloud / Day-30 GPU AI Services). To adopt Chattering across a real startup team without a custom NixOS setup, an operator needs four missing operational layers:

1. **15-Minute Production Deployment (`deploy/server/`):** Reproducible Docker Compose + Caddy HTTPS, vanilla Linux systemd (`install-server.sh`) with `design/120` Unprivileged Hub permissions, one-paste cloud-init (AWS/GCP/Hetzner), and consistent online SQLite backup/restore (`backup-restore.sh`).
2. **Zero-Touch SSO Auto-Provisioning & Group Sync (`team-lifecycle.js`, `oidc.js`, `settings.js`, `users.js`):** Live OIDC discovery + JWKS probing before saving, full group claim sync into Chattering team groups (driving Mission 5 GPU access & project rules), configurable provisioning modes (`workspace-only`, `manual-link`, `os-account-helper`), and OIDC Back-Channel Logout + manual session revocation.
3. **One-Click Instant Offboarding (`offboardUser`):** A single atomic, idempotent kill switch that locks out a departed employee across credentials, live SSE/WebSockets, Classic & v2 agent runs, Mission 5 personal laptop bridges, Mission 4 cloud project-env workspaces, hotkeys, and Anywhere phones — while refusing to offboard the owner or the operator's own account.
4. **Hub-Owned Append-Only Team Audit Trail (`audit-log.js`, `team-admin-routes.js`, `team-setup-ui.js`):** Strict `0600` JSONL log with automatic deep secret scrubbing, filtered query API, JSON & RFC-4180 CSV export, and a clean reusable `recordAuditEvent(entry)` hook for Missions 3 and 6.

---

## 2. Deployment Topologies (`deploy/server/`)

### Topology A: Docker Compose + Caddy Automatic HTTPS
- **`Dockerfile`:** Two-stage `node:24-bookworm-slim` image running as dedicated non-root `chattering` (`UID 990`, `GID 990`), `tini` PID 1, locked `runtime/` dependencies, `HEALTHCHECK` against `GET /health`, persistent `/var/lib/chattering` volume.
- **`docker-compose.yml` + `Caddyfile`:** Automatic Let's Encrypt HTTPS, `flush_interval -1` (critical so SSE `/api/events` and streaming turns are never buffered), unlimited HTTP transport read/write timeouts for long agent runs, native WebSocket proxying (`/api/v2/ws`, `/api/collab/*`, `/api/v2/remote-hands/ws`), loopback-only host debug bind (`127.0.0.1:7433`), and optional `gpu_bridge` network for co-located `deploy/gpu-services/`.
- **Isolation note:** Inside a single container there is no multi-user Linux `sudo chattering-as` host switching (`CHATTERING_UNPRIVILEGED_HUB=0` default in Docker). State is strictly isolated from host user homes under `/var/lib/chattering`, while per-person isolation uses `isolation: 'per-person'`, Mission 4 cloud project-env workspaces, and Mission 5 Remote Hands.

### Topology B: Bare-Metal / Cloud VM systemd (`install-server.sh`, Unprivileged Hub)
- Idempotent Ubuntu/Debian/RHEL installer provisioning:
  - System account `chattering` (`UID < 1000`, `/usr/sbin/nologin`, verified NOT in `chattering-people`) and group `chattering-people`.
  - `/var/lib/chattering/{config,config/pi-agent,data,cache,notes}` (`0700 chattering:chattering`), `/var/lib/chattering/runtime` (`0755 chattering:chattering`), `/var/lib/chattering/people` (`0755 root:root` + default POSIX ACL `d:u:chattering:rX`).
  - Root-owned `/usr/local/bin/chattering-as` (`0755`) and `visudo`-validated `/etc/sudoers.d/chattering` (`0440`, `Defaults!/usr/local/bin/chattering-as closefrom_override`, `NOPASSWD:SETENV:`).
  - `/etc/chattering/env` (`0640 root:chattering`) with auto-generated 32-byte hex `CHATTERING_ENV_VAULT_KEY` and `CHATTERING_SECRETS_KEY` (preserved on re-run).
  - Hardened `/etc/systemd/system/chattering.service` (`CHATTERING_UNPRIVILEGED_HUB=1`, `ProtectSystem=full`, `PrivateTmp=true`, `UMask=0077`).
    - **Critical systemd detail:** `NoNewPrivileges=no` and `ProtectHome=no` are explicitly kept because `sudo chattering-as` requires setuid privilege transition and entering `%chattering-people` user homes.
  - Optional Caddy HTTPS proxy and live `scripts/hub-status.js` readiness check.

### Topology C: One-Paste Cloud-Init (`cloud-init.yaml`)
- Targets fresh Ubuntu 24.04 AWS EC2, GCP Compute Engine, or Hetzner Cloud VMs: enables UFW (`22/tcp`, `80/tcp`, `443/tcp`, `443/udp`; blocks `7433` externally), runs `install-server.sh --with-caddy`, and enables a daily `chattering-backup.timer` calling `backup-restore.sh`.

---

## 3. Consistent Backup & Restore Strategy (`deploy/server/backup-restore.sh`)

SQLite databases in WAL mode (`v2-notebook.db`, `project-envs/state.db`, `checkpoints/metadata.sqlite`, `file-history/versions.sqlite`) **cannot** safely be backed up by raw `tar`/`cp` while the hub is running.

`backup-restore.sh` guarantees crash-consistent backups without stopping the hub:
1. **Scope separation:** Backs up precious `config/`, `data/`, and `notes/`. Explicitly excludes transient rebuildable `cache/`, `runtime/`, `people/`, `*.tmp`, and raw `-wal`/`-shm` sidecars.
2. **Online SQLite snapshots:** Every `*.db`/`*.sqlite` file is snapshotted consistently using `sqlite3 .backup` (with 15s busy timeout), automatically falling back to Node's built-in `node:sqlite` `VACUUM INTO` when the `sqlite3` CLI is absent.
3. **Double integrity verification:** Runs `PRAGMA integrity_check` on every snapshotted DB during `backup`, writes `backup-manifest.json` + `SHA256SUMS`, and re-verifies every checksum + `PRAGMA integrity_check` during `verify` and before `restore`.
4. **Safe restore & rollback:** Refuses to overwrite non-empty hub state without `--force`, moves prior `{config,data,notes}` into `<hub-dir>/.pre-restore-<timestamp>` before swapping, strips any stale `-wal`/`-shm` sidecars, and re-applies `0700`/`0600` permissions on sensitive hub files.
5. **Observability:** Records metadata in `DATA_DIR/last-backup.json` (`0600`) surfaced in `GET /api/team/backup-info` and Settings → Team.

---

## 4. SSO Auto-Provisioning, Group Sync & Session Revocation (`team-lifecycle.js`)

### Live Discovery & JWKS Probe
`POST /api/team/sso/test` (and `POST /api/team/setup-wizard` unless `verifySso: false`) executes an uncached probe against `<issuer>/.well-known/openid-configuration` AND fetches `jwks_uri`, parsing each signing JWK with `crypto.createPublicKey({ key: jwk, format: 'jwk' })` to confirm at least one valid signing key exists in Chattering's accepted algorithms (`RS256/384/512`, `PS256/384`, `ES256/384`, `EdDSA`) before persisting configuration.

### Group Claim Synchronization
When `sso.syncGroups !== false` and the configured `groupsClaim` (default `groups`) is present in the verified ID token:
- Normalizes group names via `users.cleanGroups`.
- Tracks SSO-managed memberships in `user.sso.syncedGroups` so groups removed at the IdP are immediately revoked from `user.groups`, while locally-assigned non-SSO groups remain intact and absent claims do not wipe local groups.
- Registers synced group IDs in `roster.groups` so Mission 5 (`RemoteHandsRegistry`) team GPU node policies and project access rules see new groups immediately.

### Provisioning Modes (`sso.provisioningMode`)
| Mode | Behavior | UI Status |
|---|---|---|
| `workspace-only` *(default)* | Users sign in directly and run in Mission 4 cloud project-envs / personal Remote Hands; no Linux OS account required (unless `unprivilegedHub` / `accountsRequired` is on, which flags `pending-os-account`). | `Workspace-only` (or `OS account needed` if hub requires OS accounts) |
| `manual-link` | User is provisioned in the roster and flagged for admin OS account linking in Settings → People. | `OS account needed` (amber badge) |
| `os-account-helper` | Invokes an administrator-configured absolute executable (`sso.osProvisionHelper` or `CHATTERING_OS_PROVISION_HELPER`) via `execFile` (never a shell, strict path validation, 15s timeout), feeding JSON on stdin and expecting `{ ok: true, account, models }` on stdout. Validates POSIX username, rejects `root` and `serviceUser`, links account, and refreshes `accountManager`. | `OS: <account>` (or `Provision failed` with safe scrubbed message) |

### Session Revocation & OIDC Back-Channel Logout
- **Manual revocation:** `POST /api/team/sessions/revoke` revokes all `session` credentials and closes live SSE, Collab WS, and v2 WS connections without disabling the user.
- **OIDC Back-Channel Logout 1.0:** When `sso.backchannelLogout` is enabled, `POST /auth/sso/backchannel-logout` verifies the signed `logout_token` (JWKS signature, `iss`, `aud`, `events['http://schemas.openid.net/event/backchannel-logout']`, absence of `nonce`), locates the user by `(iss, sub)` or `sid`, and immediately revokes all active sessions and live sockets.

---

## 5. One-Click Instant Offboarding (`offboardUser`)

`POST /api/team/offboard` executes an atomic, idempotent revocation sequence:

1. **Pre-flight guards:** Refuses offboarding the owner / last active owner (`409 LAST_OWNER_PROTECTED`) and refuses self-offboarding (`409 SELF_OFFBOARD_FORBIDDEN`).
2. **Immediate lock-out (synchronous roster write):** Sets `user.disabled = true`, records `offboardedAt` / `offboardedBy`, revokes ALL non-install credentials (`session` + `invite`), revokes open invites created by the departed user, and persists `users.json` **first** so every subsequent HTTP/WS request fails authentication immediately.
3. **Live socket termination:**
   - Closes all `/api/events` SSE streams for the user (`event: revoked` + socket destroy).
   - Closes all live Yjs collaborative editing WebSockets (`collab.closeUser(userId)` with close code `4003`).
   - Closes all `/api/v2/ws` EventBus WebSockets via `v2Bridge.stopUser`.
4. **Compute & agent termination:**
   - Aborts active Classic `headlessRuns` requested by the user.
   - Stops Classic Pi SDK walls, revokes `keyProxy` tokens, kills guest/person systemd slices, stops live terminals (`liveTerminalsLib.stopUser`), stops v2 runs/delegations/goals/compute graphs/Hands pools (`v2Bridge.stopUser`), and forgets their `account-host.js` process.
5. **Connected device & bridge revocation:**
   - Immediately disconnects & revokes all Mission 5 Remote Hands personal laptop nodes (`remoteHandsRegistry.revokeAllForUser`, WS close `4003 REVOKED`).
   - Revokes all paired hotkeys helpers & browser extensions (`hotkeyStore.forgetPerson`, waking long-pollers).
   - Prunes all Anywhere paired phones (`anywhere.prune`, closing active WebRTC/relay tunnels).
   - Removes sync peers acting as the user (configurable via `revokeSyncPeers`).
6. **Mission 4 cloud project-env workspaces:**
   - Default (`destroyWorkspaces: false`): transitions active `running`/`ready` workspaces to `sleeping`, immediately stopping compute containers while preserving git worktrees and uncommitted work for teammate handoff/forking.
   - Explicit destroy (`destroyWorkspaces: true`): destroys all non-destroyed workspaces owned by the user.
7. **Audit receipt:** Appends a complete `user.offboarded` record summarizing every revoked resource and returns the structured receipt (including `auditId` and per-subsystem counts). Re-running on an already-disabled user succeeds idempotently (`idempotent: true`) to sweep any remaining workspaces or stragglers.

---

## 6. Team Audit Log (`audit-log.js`)

- **Storage:** Hub-owned append-only JSONL at `DATA_DIR/audit-log.jsonl` (`0600`, marked `// hub-own:` — zero disk-ratchet regression).
- **Schema:** `{ id, ts, action, actorId, actorName, targetType, targetId, ip, ok, detail }`.
- **Deep Secret Scrubbing:** Recursively redacts sensitive keys (`*secret*`, `*token*`, `*password*`, `*apiKey*`, `*credential*`, `*cookie*`, `*authorization*`, etc., while preserving safe metadata keys like `hasClientSecret`, `secretName`, `credentialsRevoked`) AND scrubs bearer/basic headers, JWTs, `chn_`/`chk_`/`chwh_` credentials, provider API keys (`sk-`, `ghp_`, `xox*`, `AIza`, `AKIA`), and URL query secrets even inside free-text error strings.
- **Export & Query:** `GET /api/team/audit` supports `since`, `until`, `action`, `actionPrefix`, `actorId`, `targetType`, `targetId`, `ok`, `q`, `limit`, `offset`; `GET /api/team/audit/export?format=json|csv` serves downloadable JSON or strict RFC-4180 CSV (`\r\n`, quoted escaping).
- **Reusable Hook for Wave 2 / Wave 3:** `server.js` exposes `recordAuditEvent(entry)` (automatically populating `ip` via `requestContext`) already wired into SSO sign-ins/failures, user/role/group/account mutations, offboarding, Remote Hands enrollment/revocation, Project-Env secret & privilege changes, AI services updates, and Team Setup Wizard actions. Missions 3 (Company AI Gateway) and 6 (Team Signals & Connectors) can call `recordAuditEvent(...)` directly on merge.

---

## 7. Explicit Trade-Offs & Wave 3 Notes

1. **Docker vs. Bare-Metal OS Account Isolation:** Docker Compose gives the fastest ~5-minute cloud startup with non-root UID 990 + Caddy HTTPS, but cannot use host `sudo chattering-as` across multiple Linux users inside a standard unprivileged container (`cap_drop: ALL`, `no-new-privileges:true`). Teams needing per-person Linux OS account boundaries (`CHATTERING_UNPRIVILEGED_HUB=1`) should deploy with `install-server.sh` or `cloud-init.yaml` on a Linux VM/bare-metal host; Docker teams should isolate per-person compute via Mission 4 Cloud Project Environments and Mission 5 Remote Hands.
2. **Sync Append-Only Audit JSONL vs. External SIEM:** `audit-log.jsonl` appends synchronously (`<2 KB` lines, atomic POSIX append under `PIPE_BUF`) so offboarding and security events survive immediate crashes without buffering loss, and supports pull-based JSON/CSV export. It does not yet implement log rotation/archiving or push streaming (syslog/OTLP/Webhook SIEM forwarding) — straightforward to layer onto `onRecord` in Wave 3.
3. **No Built-In SCIM 2.0 Directory Push Yet:** Group membership and role sync run on every OIDC sign-in (with configurable session TTL, default 12h), complemented by instant admin offboarding (`POST /api/team/offboard`) and OIDC Back-Channel Logout 1.0 (`POST /auth/sso/backchannel-logout`). Full push SCIM 2.0 provisioning/deprovisioning (`/scim/v2/Users`, `/scim/v2/Groups`) can plug directly into `teamLifecycle.offboardUser` and `users.js` in a future milestone.
4. **Master Key Custody on Bare-Metal Backups:** `backup-restore.sh` backs up `/var/lib/chattering/{config,data,notes}` cleanly, intentionally excluding `/etc/chattering/env` so encrypted secret blobs (`secrets.enc.json`, `ai-services-secrets.json`) and their external env master keys (`CHATTERING_ENV_VAULT_KEY`, `CHATTERING_SECRETS_KEY`) are not stored inside the same tarball by default. Operators must store `/etc/chattering/env` separately in KMS or a password vault.
5. **Offboarding Preserves Attributed History & Worktrees by Default:** Offboarding disables the user rather than deleting their roster record (keeping historical authorship/attribution intact) and defaults to sleeping rather than destroying Mission 4 workspaces so teammates can fork/recover uncommitted work. Permanent workspace destruction is an explicit opt-in checkbox (`destroyWorkspaces: true`).
6. **Household Mode Zero-Regression Guarantee:** Every new feature is additive and owner-gated (`policy.js`: `/api/team/*` = `owner`); existing single-user/household installations experience zero behavior changes.
