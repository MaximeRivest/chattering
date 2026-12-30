# Design 128 — Startup Chattering Hardening, Concurrency Profile & Pilot Readiness

**Status:** Verified on branch `startup/m8b-concurrency-and-pilot-e2e` (base `master` `6d8bd93`)  
**Scope:** Wave 3 · Mission 8B — 25-user concurrency profiling, SQLite WAL & hot-path hardening, `/ready` graceful drain & zero-drop upgrades (`deploy/server/upgrade.sh`), real Chromium UI verification across all startup surfaces, and full-stack 7-mission Startup Pilot E2E.

---

## 1. Executive Summary

All seven Startup Chattering subsystems (M1 Unprivileged Hub / `CHATTERING_HUB_DIR`, M2 Team Deploy & Lifecycle, M3 Company AI Gateway & Tool Credentials Vault, M4 Standardized Cloud Project Environments, M5 Remote Hands Bridge, M6 Team Signals & Safe Automations, and M7 Pluggable AI Services) were profiled under 25-user concurrent load, exercised together on one live isolated Hub, and clicked through as both **Admin** and **Member** in real headless Chromium across **Light**, **Dark**, and **Binary E-Ink** themes.

**Outcome:**
- **0% error rate** under 25 concurrent users, 25 simultaneous SSE streams, concurrent AI Gateway proxy calls (`spend.db`), signed Slack webhook bursts (`signals.sqlite`), encrypted Tool Vault writes, audit log queries, backup scans, and FTS5 searches — **zero `500`s, zero `SQLITE_BUSY`**.
- **2.1× faster total burst wall time**, **8.6× lower overall p95 HTTP latency** (`940.25 ms → 109.85 ms` on the matched apples-to-apples 25-user baseline), **30× faster `/api/project-envs` p50**, **206× faster `/api/team/setup-status` p50**, and **-43% lower peak event-loop stall** (`63.14 ms → 35.75 ms`).
- **12 real production bugs** (concurrency stalls, missing SQLite `busy_timeout`, Team/Personal Automation 30-minute completion hang, `gitMeta.gitDirOf` crash, Day-1 semantic search `ReferenceError`, and 4 real Chromium Member `401`/`403` console errors) diagnosed and fixed cleanly with **zero changes to `test/disk-ratchet-baseline.json`**.
- **Zero-drop readiness & drain:** Added `GET /ready` (`200` healthy / `503 { draining: true }` during drain), ordered graceful shutdown closing SSE, HTTP keep-alive, active v2/Classic runs, and all SQLite stores (`WAL` checkpointed), plus `deploy/server/upgrade.sh` (`bash -n` + live `--dry-run` verified).

---

## 2. Concurrency & Event-Loop Benchmarks (25 Concurrent Users)

### 2.1 Controlled Before vs. After Comparison (Matched 25-User Workload)

Workload: 25 concurrent users + 25 live `/api/events` SSE streams (436 mixed requests, 2,500 pre-seeded `audit-log.jsonl` records, 1,200 hub state files) measured against an isolated `server.js` with Node's `perf_hooks.monitorEventLoopDelay({ resolution: 10 })`:

| Metric | Before (`6d8bd93`) | After (M8B Hardened) | Improvement |
|---|---:|---:|---:|
| Burst wall time (436 reqs, 25 users, 25 SSE) | 2,680 ms | 1,272 ms | **2.1× faster** |
| Error rate (`500` / `SQLITE_BUSY`) | 0% | 0% | 0% |
| Overall HTTP latency **p50** | 15.78 ms | 20.83 ms | ~flat (more parallel overlap) |
| Overall HTTP latency **p95** | 940.25 ms | **109.85 ms** | **8.6× faster** |
| Overall HTTP latency **p99** | 1,289.60 ms | **222.87 ms** | **5.8× faster** |
| `GET /api/project-envs` **p50 / p99** | 649.08 / 1,421.74 ms | **21.39 / 138.17 ms** | **30× / 10.3× faster** |
| `GET /api/team/setup-status` **p50** | 142.41 ms | **0.69 ms** | **206× faster** |
| `GET /api/team/backup-info` **p50** | 8.62 ms | **0.82 ms** | **10.5× faster** |
| `GET /api/v2/conversations` **p50 / p95** | 23.80 / 198.23 ms | **12.86 / 48.26 ms** | **1.9× / 4.1× faster** |
| `GET /api/search` **p50 / p95** | 61.08 / 108.88 ms | **33.37 / 71.74 ms** | **1.8× / 1.5× faster** |
| Event-loop delay **p50 / p95 / p99 / max** | 10.15 / 20.91 / 38.08 / 63.14 ms | **10.24 / 22.77 / 33.85 / 35.75 ms** | **-43% max stall** |
| Server RSS / Heap Used | 250.8 / 60.5 MB | **227.3 / 47.4 MB** | **-23.5 MB RSS** |

### 2.2 Full Mixed Read/Write + AI Gateway + Webhook + Graceful Drain Suite (`test/startup-concurrency-load.test.js`)

Workload: 25 concurrent users + 25 live SSE streams (`2,646` SSE frames) + 926 mixed HTTP requests + 15 concurrent Company AI Gateway upstream calls (`spend.db` writes) + 36 signed Slack webhooks (`signals.sqlite` writes) + 25 concurrent encrypted Tool Vault writes + 5 concurrent real v2 agent turns + 100 FTS5 searches + 2,500 pre-seeded audit lines + 1,000 hub files:

- **Errors:** `0 / 926` (`0%`), **zero `SQLITE_BUSY`** in stderr
- **Overall HTTP Latency:** `p50 = 18.19 ms`, `p95 = 89.25 ms`, `p99 = 215.95 ms`
- **Server Event-Loop Delay (`GET /api/app/status`):** `p50 = 10.13 ms`, `p95 = 18.14 ms`, `p99 = 40.27 ms`, `max = 232.52 ms` (single cold hands-worker spawn burst), `rss = 315.5 MB`, `heap = 77.4 MB`
- **Selected Hot Endpoints:**
  - `GET /api/project-envs` (n=100): `p50 = 12.84 ms`, `p95 = 58.08 ms`, `p99 = 83.33 ms`
  - `GET /api/ai-gateway/my-standing` (n=100): `p50 = 10.53 ms`, `p95 = 58.19 ms`, `p99 = 65.36 ms`
  - `GET /api/ai-gateway/spend` (n=16): `p50 = 12.78 ms`, `p95 = 33.96 ms`
  - `GET /api/team/audit` (n=16 over 2,500+ entries): `p50 = 10.74 ms`, `p95 = 50.32 ms`
  - `GET /api/team/backup-info` (n=16 over 1,000+ files): `p50 = 5.92 ms`, `p95 = 37.30 ms`
  - `GET /api/team/setup-status` (n=16): `p50 = 12.86 ms`, `p95 = 40.28 ms`
  - `GET /api/team-signals` (n=100): `p50 = 13.52 ms`, `p95 = 43.34 ms`, `p99 = 50.72 ms`
  - `POST /api/webhooks/slack/:id` (n=36 signed writes): `p50 = 12.89 ms`, `p95 = 53.33 ms`, `p99 = 57.36 ms`
  - `POST /api/tool-credentials` (n=25 vault writes): `p50 = 38.00 ms`, `p95 = 54.92 ms`, `p99 = 58.55 ms`
  - `GET /api/v2/conversations` (n=100): `p50 = 32.72 ms`, `p95 = 74.02 ms`, `p99 = 82.73 ms`
  - `GET /api/search` (n=100): `p50 = 42.69 ms`, `p95 = 132.78 ms`, `p99 = 161.70 ms`
- **Graceful Drain under 25 Live SSE Clients:** `GET /ready` flipped immediately to `503 { ok: false, ready: false, draining: true }`, `25/25` SSE clients closed cleanly, process exited **`0` in `546 ms`** (including `300 ms` grace window), and every SQLite DB passed `PRAGMA integrity_check === 'ok'`.

---

## 3. Real Bugs & Bottlenecks Found and Fixed

### 3.1 Concurrency, SQLite & Hot-Path Hardening
1. **Standardized SQLite `PRAGMA busy_timeout = 10000`, `synchronous = NORMAL`, and `WAL` checkpoints on close:**
   - `fileledger.js` and `artifact-index.js` previously had **no `busy_timeout`** at all; `project-env-manager.js`, `ai-gateway-proxy.js`, `team-signals-store.js`, `semantic-embeddings.js`, `v2/brain/notebook.js`, `searchindex.js`, and `usageanalytics.js` were standardized to `PRAGMA busy_timeout = 10000;` with `PRAGMA wal_checkpoint(PASSIVE)` during clean close.
   - `ai-gateway-proxy.js`: Pre-prepared all 10 `spend.db` summary & breaker read SQL statements once at startup instead of re-preparing on every `GET /api/ai-gateway` / `/spend` call.
2. **Eliminated synchronous `audit-log.js` full-file re-reads & per-write stat churn:**
   - `audit-log.js`: Made `ensureFile()` lazy (once + `ENOENT` retry) and added an `(ino, size, mtimeMs)`-validated incremental delta-read cache in `readAllFromDisk()` so steady-state queries do zero disk reads and growth reads only newly appended bytes.
3. **Eliminated serial `probeDrivers` & synchronous hub-dir walks:**
   - `v2/hands/project-env-ops.js`: Parallelized `docker`, `podman`, `worktree-bwrap`, and `nix` binary probes via `Promise.all`.
   - `project-env-manager.js` & `project-env-routes.js`: Added 30s TTL + single-flight `probeDrivers` cache keyed by account (`?refresh=1` bypasses).
   - `team-admin-routes.js`: Replaced synchronous `scanHubDir` on hot routes with chunked-async `scanHubDirAsync` / `inspectHubBackupInfoAsync` (32-file `Promise.all` batches) + single-flight 10s–15s caches for `backup-info`, `hub-status`, and `ai-readiness` (`?refresh=1` bypasses).
   - `unprivileged-hub.js`: Cached `currentUserGroups()` (`id -Gn`) for 60s.
   - `ai-gateway-vault.js` & `team-signals-store.js`: Added `(ino, size, mtimeMs)` read caches invalidated immediately on atomic writes (preserving exact encryption/AAD semantics untouched).
4. **Prevented cold-boot `discover()` thundering herd:**
   - `v2/brain/coordinator.js`: Added per-target single-flight coalescing (`_discoverInflight`) to `AgentCoordinator.discover()` so 25 simultaneous first turns share one adapter discovery probe instead of spawning 125 parallel CLI processes.
5. **Hardened SSE fan-out & cleanup + server telemetry:**
   - `server.js`: Hardened `writeSseFrame` to prune dead/destroyed sockets, `unref()`'d heartbeat timers, added `closeAllSseForShutdown()` emitting `event: shutdown`, and exposed continuous `perf_hooks.monitorEventLoopDelay` (`eventLoop`), `draining`, `sseClients`, and `memoryMB` on `GET /api/app/status`.

### 3.2 Critical Integration & Cross-Mission Bugs Fixed
6. **Team & Personal Autonomous Systems 30-Minute Completion Hang (`server.js:14066`, `server.js:36123`):**
   - `launchV2Turn` listened only for `ev.type === 'node_updated' || ev.type === 'node_finished'`, whereas `v2/brain/coordinator.js` emits `eventType: 'node_status'` on terminal transitions (`completed`, `incomplete`, `failed`, `cancelled`). Every real end-to-end automation run hung until the 30-minute timeout and never triggered `team_approvals` or Slack alerts. Fixed both listeners to handle `'node_status'` and `'incomplete'`.
7. **`/api/repo/worktrees` 400 Crash (`gitMeta.gitDirOf is not a function`) (`server.js`, `person-ops.js`):**
   - Five call sites in `server.js` invoked `gitMeta.gitDirOf` / `gitMeta.commonDirOf`, which were missing from the `gitMeta` wrapper. Added `'git.gitDir'` and `'git.commonDirOf'` operations to `person-ops.js` and exposed them on `gitMeta`.
8. **Day-1 Cloud Semantic Search `ReferenceError: searchSvc is not defined` (`server.js:30600`):**
   - Typo (`searchSvc` instead of `searchService`) silently threw inside a `try/catch`, disabling FTS5 lexical score boosting for Day-1 OpenAI Embeddings search. Fixed to `searchService`.
9. **Cold-Boot Setup Checklist Blind Spots (`server.js:35820-35851`):**
   - `getProjectEnvDrivers` returned `null` before the first `/api/project-envs` visit, and `getAiReadiness` ignored configured Company AI Gateway providers (`gateway:<id>`). Both now report accurate readiness immediately on cold boot.
10. **Unclosed `semanticVecs` SQLite Store on Shutdown (`server.js`):**
    - `shutdownGracefully()` previously did not close `semanticVecs` and closed `teamSignalsSystemInstance` before `v2BridgeInstance.shutdown()` drained runs. Reordered shutdown so active runs finish cleanly before SQLite stores checkpoint and close.

### 3.3 Real Headless Chromium UI Bugs Fixed (Zero Console/Network Errors)
11. **Member `403` Console Errors on Settings & Shell Load:**
    - `ai-gateway-ui.js`: Checked `settingsState.canManageUsers === false` before fetching admin-only `/api/ai-gateway` (now routes directly to `/api/ai-gateway/my-standing`).
    - `app-update-ui.js` & `app.html`: Guarded `/api/app/update` with `canCheckServerUpdate()` and `/_chattering/update` with `wayBack`, triggering `AppUpdateUI.load()` cleanly once `loadSettings()` confirms admin tier.
    - `voice-commands.js`: Guarded `frogKnowKey()` and `frogVoiceConnected()` with `canUseFrogApi()` so non-owner members never fire `403` requests to `/api/frog/home` or `/api/frog/talk`.
12. **`401 /manifest.webmanifest` Browser Error (`app.html:13`):**
    - Added `crossorigin="use-credentials"` to `<link id="appManifest" rel="manifest">` so authenticated team installations load the PWA manifest with session cookies cleanly.

---

## 4. Production Readiness, Graceful Drain & Zero-Drop Upgrade Contract

### 4.1 Liveness (`GET /health`) vs. Readiness (`GET /ready`)

Both routes are classified in `policy.js` `BEFORE_SIGN_IN` so reverse proxies, Caddy, Docker healthchecks, and Kubernetes/load balancers can probe them without credentials:

- **`GET /health` (Liveness):** Backward-compatible `200 { ok: true }` while the HTTP process is alive.
- **`GET /ready` & `HEAD /ready` (Readiness / Drain Gate):**
  - Healthy: `200 { ok: true, ready: true, draining: false, activeRuns: <n> }`
  - Once `SIGTERM`/`SIGINT` triggers `shutdownGracefully()`: immediately flips to `503 { ok: false, ready: false, draining: true, activeRuns: <n> }` with `Connection: close`.
  - Reverse proxies / load balancers should point readiness healthchecks at `GET /ready` and liveness probes at `GET /health`.

### 4.2 Ordered Graceful Shutdown (`SIGTERM` / `SIGINT`)

1. Set `shuttingDown = true` immediately (`GET /ready` begins returning `503`).
2. Wait optional `CHATTERING_DRAIN_GRACE_MS` (default `0` locally; recommended `2000–5000` behind load balancers so proxy healthchecks observe `503` before listeners close).
3. Stop team-signals background polling while keeping its SQLite store open for in-flight completions.
4. Close SSE streams cleanly (`event: shutdown`) and stop accepting new HTTP/HTTPS/preview connections (`srv.close()` + `closeIdleConnections()`).
5. Drain/shut down active agent turns (`v2BridgeInstance.shutdown()`, Classic workers, Remote Hands registry, AI Gateway proxy).
6. Checkpoint WAL (`PRAGMA wal_checkpoint(PASSIVE)`) and close all SQLite stores (`v2-notebook.db`, `project-envs/state.db`, `ai-gateway/spend.db`, `team-signals/signals.sqlite`, `semantic-vectors.sqlite`, `search.db`, `usage.db`, `files.db`, `versions.sqlite`, `checkpoints/metadata.sqlite`).
7. Exit `0` (with 15s hard-exit safety watchdog).

### 4.3 Zero-Drop Upgrade Helper (`deploy/server/upgrade.sh`)

```bash
# Preview every step against a live Hub without changing state
bash deploy/server/upgrade.sh --dry-run --hub-dir /var/lib/chattering --url http://127.0.0.1:7433

# Production systemd upgrade (takes verified SQLite backup, waits for activeRuns == 0, updates, restarts, verifies)
sudo bash deploy/server/upgrade.sh --mode systemd --hub-dir /var/lib/chattering --wait-idle 300

# Production Docker Compose upgrade
bash deploy/server/upgrade.sh --mode docker --hub-dir /var/lib/chattering --wait-idle 300
```

Steps enforced automatically:
1. **Pre-flight probe:** verifies `/health` and `/ready`.
2. **Pre-upgrade online backup:** invokes `deploy/server/backup-restore.sh backup` + `verify` (consistent SQLite snapshots + `PRAGMA integrity_check`).
3. **Active-run drain wait:** polls `/ready` (and `/api/app/status` when token provided) until `activeRuns == 0` (up to `--wait-idle` seconds).
4. **Apply & restart:** `git pull --ff-only` + `npm ci --prefix runtime --omit=dev` + `systemctl restart chattering` (or `docker compose pull && up -d`).
5. **Post-upgrade verification:** polls `/health` (200), `/ready` (200 `ready=true`), and `scripts/hub-status.js`; prints exact rollback instructions referencing the pre-upgrade snapshot archive if any check fails.

---

## 5. Verification Matrix

All required and regression test suites verified passing with zero modifications to `test/disk-ratchet-baseline.json`:

- **Static & syntax checks:** `node --check` on every modified/added `.js` file, `bash -n deploy/server/upgrade.sh`, `node:vm` `Script` validation on all inline `<script>` blocks in `app.html`, `git diff --check`.
- **Policy & Disk-Ratchet:** `test/disk-ratchet.test.js`, `test/policy.test.js`.
- **Full-Stack 7-Mission Startup Pilot E2E:** `test/startup-pilot-e2e.test.js` (Boot + Setup Wizard + live OIDC JWKS + Cloud AI Services + Company AI Gateway + OIDC PKCE Alice/Bob + `worktree-bwrap` Cloud Env + real `RemoteHandsAgent` GPU & Laptop bridges + Tool Vault isolation + live streaming `cgw_` turn + `spend.db` + Bob Teammate Fork + remote GPU turn + signed Slack/GitHub webhooks + dedupe + `<untrusted_signal>` clamping + Alice approval + instant Bob offboarding + Audit JSON/CSV zero-secret check + real `backup-restore.sh` backup/verify/restore + `upgrade.sh --dry-run` + graceful `SIGTERM` drain).
- **Real Headless Chromium UI E2E:** `test/startup-ui-e2e.test.js` (Admin + Member across all 6 startup surfaces in Light, Dark, and Binary E-Ink themes: 0 page errors, 0 console errors, 0 HTTP ≥ 400).
- **25-Concurrent-User Load & Drain Test:** `test/startup-concurrency-load.test.js` (926 requests, 25 SSE streams, 15 concurrent gateway proxy calls, 36 webhooks, 0% error rate, 0 `SQLITE_BUSY`, clean `546 ms` drain).
- **Subsystem Regressions:** `test/audit-log.test.js`, `test/team-admin-api.test.js`, `test/ai-gateway.test.js`, `test/ai-gateway-api.test.js`, `test/ai-services-api.test.js`, `test/project-env-api.test.js`, `test/team-signals-api.test.js`, `test/app-update-server.test.js`, `v2/test/coordinator.test.js`.

---

## 6. Startup Pilot Launch Checklist (Live Rehearsal Guide)

Use this sequence when launching a fresh startup Hub:

1. **Choose Deployment Topology:**
   - **Cloud VM / Docker (Fastest Day-1):** `CHATTERING_HUB_DIR=/var/lib/chattering`, `CHATTERING_UNPRIVILEGED_HUB=0`, `CHATTERING_DRAIN_GRACE_MS=3000`, `provisioningMode: workspace-only` (isolation via `worktree-bwrap` / Docker Cloud Project Envs + Remote Hands).
   - **Bare-Metal Multi-Tenant Linux (OS-account isolation):** `deploy/server/install-server.sh` (`CHATTERING_UNPRIVILEGED_HUB=1` + root-owned `chattering-as` + per-person Linux accounts in `%chattering-people`). *Note:* In unprivileged mode, users without a linked Linux OS account are intentionally blocked from spawning local host processes until linked in Settings → People.
2. **Reverse Proxy & TLS:** Terminate HTTPS (Caddy/Nginx/ALB) at your public domain (`CHATTERING_PUBLIC_URL=https://chat.yourcompany.com`), enable WebSocket upgrades for `/api/v2/ws`, `/api/v2/remote-hands/ws`, and `/collab`, and point proxy readiness healthchecks to `GET /ready`.
3. **Run Team Setup Wizard (Settings → Team):**
   - Set public HTTPS URL, verify OIDC Discovery + JWKS probe, enable `autoProvision` & `syncGroups`, set `allowedDomains`.
4. **Configure Day-1 Cloud AI Services (Settings → AI Services):**
   - Configure OpenAI STT/Embeddings + ElevenLabs/OpenAI TTS (or self-hosted GPU services) and click **Test** on each card.
5. **Configure Company AI Gateway (Settings → Company AI Gateway):**
   - Add pooled Anthropic / OpenAI / Gemini providers, click **Test**, set company/group/person budgets and default billing policy (`company-pool` or `hybrid`).
6. **Register First Project & Compute Nodes:**
   - Add `.chattering/env.json` to your main repo, store write-only project dev secrets in **Project Overview → Environment**, and optionally pair team GPU boxes (`v2/hands/remote-agent.js` with `scope: team`, `groups: ['ml-eng']`) or personal laptops (`--mode laptop --allow-dir ... --max-access ask`).
7. **Connect Company Signals & Guarded Automations (`#systems` → Team Lane):**
   - Add Slack/GitHub Company Connectors, run one initial **Poll** to discover channel names, point Slack/GitHub webhooks to `/api/webhooks/{slack,github}/<connectorId>`, and verify external triggers remain clamped to `ask` with approver groups configured.
8. **Schedule Automated Online Backups & Practice One Offboarding Drill:**
   - Add a nightly cron/systemd timer for `deploy/server/backup-restore.sh backup --hub-dir /var/lib/chattering --out /var/backups/chattering --keep 14`.
   - Confirm `Settings → Team → Backups & SQLite WAL` shows `ok` and rehearse one test offboarding + `GET /api/team/audit/export?format=csv`.

### Explicit Operational Trade-Offs
- **Cold Adapter Discovery (~6–8s on first turn after restart):** Single-flight coalescing prevents multi-user storms on cold start, so only the very first turn after a process restart pays CLI catalog probing latency; subsequent turns dispatch immediately from cache.
- **Slack Webhook Channel Filtering:** Slack Events API payloads carry channel IDs (`C...`) rather than `#channel-name`. Run one initial connector poll (or wait for the first automatic poll tick) so `cursor.channelNames` resolves channel IDs to `#name` filters cleanly.
- **Backup & Driver Caches (10s–30s TTL):** `/api/team/backup-info`, `/api/team/setup-status`, and `/api/project-envs` cache metadata briefly to keep 25+ concurrent users fast; append `?refresh=1` (or click Refresh in the UI) whenever immediate post-mutation disk inspection is needed.
