# 122 · Networked "Remote Hands" Bridge

## 1. Problem & Design Goal

Chattering v2 separates the **Brain** (control plane, notebook ledger, routing, auth, delegation graph, UI) from the **Hands** (`v2/hands/worker.js`, which runs AI harnesses, reads/writes project files, runs git diffs, and spawns tools). Until now, Brain and Hands communicated only over local Node.js IPC (`child_process.fork`) on the same machine as the Hub.

Startup teams need two additional compute topologies without opening inbound ports, managing SSH keys, or weakening personal privacy:

1. **Shared Compute / GPU Servers (`--mode server`, `scope: 'team'`):** GPU boxes, build hosts, macOS runners, or isolated compute servers behind private VPCs/NATs that connect **outbound** to the Team Hub and are usable only by authorized team groups.
2. **Opt-In Employee Laptop Companion (`--mode laptop`, `scope: 'personal'`):** An employee's own laptop that connects **outbound** to the Team Hub so *that person alone* can run agents against explicitly shared local folders, with independent client-side safety rails that hold even if the Hub is misconfigured or compromised.

Both run the **same standalone daemon** (`v2/hands/remote-agent.js` / `chattering node ...`), speaking one transport-agnostic wire protocol (`v2/protocol/hands-transport.js`) over an authenticated outbound WebSocket (`/api/v2/remote-hands/ws`).

```
┌─────────────────────────────────────────────────────────────────────────┐
│ Team Hub (Brain)                                                        │
│                                                                         │
│  v1-bridge / AgentCoordinator / DelegationManager                       │
│        │  executionTarget:                                              │
│        ├── { kind: 'local' } ──────────────► HandsClient (Node IPC)     │
│        ├── { kind: 'project-env', ... } ───► Mission 4 Cloud Env        │
│        └── { kind: 'remote-node', nodeId }                              │
│                    │  authorize(identity, node)                         │
│                    ▼                                                    │
│            RemoteHandsRegistry ──► RemoteHandsClient                    │
│                    ▲                                                    │
│                    │  outbound WSS /api/v2/remote-hands/ws              │
└────────────────────┼────────────────────────────────────────────────────┘
                     │  Authorization: Bearer chn_<256-bit>
         ┌───────────┴────────────────────────────────┐
         │                                            │
┌────────┴──────────────────────┐   ┌─────────────────┴───────────────────┐
│ GPU / Build Server            │   │ Employee Laptop Companion           │
│ chattering node run           │   │ chattering node run --mode laptop   │
│   --mode server               │   │   --allow-dir ~/Projects/app        │
│                               │   │   --max-access ask                  │
│ RemoteHandsAgent              │   │ RemoteHandsAgent                    │
│   └─ RemoteNodePolicyGuard    │   │   ├─ RemoteNodePolicyGuard (strict) │
│   └─ local v2/hands/worker.js │   │   ├─ Local Pause Control Socket     │
│   └─ GPU/HW/Harness telemetry │   │   ├─ hotkeys-device.js hook         │
└───────────────────────────────┘   │   └─ local v2/hands/worker.js       │
                                    └─────────────────────────────────────┘
```

---

## 2. Unified `executionTarget` Contract (Shared With Mission 4)

All Brain APIs, conversation metadata, coordinator dispatches, delegations, MCP tools, and UI controls share one canonical `executionTarget` shape (normalized by `normalizeExecutionTarget` in `v2/protocol/hands-transport.js`):

| `kind` | Shape | Owner |
|---|---|---|
| `local` | `{ kind: 'local' }` | Default local Hands on the Hub (existing behavior) |
| `project-env` | `{ kind: 'project-env', envId?, workspaceId?, projectPath? }` | Mission 4 standardized cloud project environments |
| `remote-node` | `{ kind: 'remote-node', nodeId, cwd? }` | Mission 5 enrolled GPU server or owner's opt-in laptop |

Conversations persist `meta.executionTarget` when non-local; `AgentCoordinator` maintains separate catalog caches and external harness binding scopes (`remote:<nodeId>`) per target so session IDs on a remote host never collide with local Hub sessions.

---

## 3. Wire Protocol (`v2/protocol/hands-transport.js`)

`v2/protocol/hands-transport.js` is a pure module (zero `fs`, `child_process`, or network imports) defining the JSON-RPC + streaming event framing shared between local IPC and outbound WebSockets:

### Frame Types
- **Session lifecycle:** `hello` (agent -> hub: `protocolVersion`, `mode`, `hardware`, `tags`, `harnesses`, `allowedDirs`, `maxAccess`, `paused`, `agentVersion`), `hello_ack` (hub -> agent: `nodeId`, `name`, `scope`, `paused`, `heartbeatMs`, `heartbeatTimeoutMs`), `capabilities` (agent -> hub updates), `goodbye`.
- **RPC:** `rpc_req` (`id`, `op`, `args`), `rpc_res` (`id`, `ok`, `result` | `error` with `{ message, code, status }`).
- **Streaming agent runs:** `run_event` (`runId`, `seq`, `event`), `run_done` (`runId`), `run_error` (`runId`, `error`), `run_abort` (`runId`, `reason`).
- **Control & health:** `pause_state` (bidirectional: `{ paused, source, reason }`), `flow_credit`, `ping` / `pong` (heartbeat + RTT measurement).

### Safety & Resilience Limits
- **Frame size limit:** 16 MiB (`MAX_FRAME_BYTES`); oversized or malformed frames fail fast.
- **Prototype-pollution rejection:** `decodeFrame` recursively rejects `__proto__`, `constructor`, and `prototype` keys before handing any frame to application logic.
- **Concurrency & backpressure:** `HandsRpcSession` bounds in-flight RPCs (`MAX_INFLIGHT_RPCS = 128`), concurrent runs (`MAX_ACTIVE_RUNS = 32`), and socket send buffer (`WS_BACKPRESSURE_HIGH_WATER = 8 MiB`).
- **Liveness & lid-close handling:** Heartbeat pings (`20s` default; configurable for tests) with a strict liveness timeout (`50s` default). On timeout or socket drop:
  - Hub marks the node `offline`, rejects all in-flight RPCs with `REMOTE_NODE_DISCONNECTED` (`503`), and fails all active run streams cleanly (never hanging forever when a laptop sleeps!).
  - Remote agent aborts any active local worker runs immediately and reconnects with jittered exponential backoff (`1s` -> `30s`).
- **Permanent vs. transient WebSocket close codes:**
  - `4001` (`AUTH_FAILED`), `4003` (`REVOKED`), `4009` (`PROTOCOL_MISMATCH`): permanent — the remote agent stops reconnecting instead of hammering the Hub.
  - `4002` (`HELLO_TIMEOUT`), `4004` (`SUPERSEDED`), `4005` (`HEARTBEAT_TIMEOUT`), `4008` (`HUB_SHUTDOWN`): transient — agent reconnects cleanly with backoff.

---

## 4. Enrollment, Pairing & Credential Lifecycle

Modeled on Chattering's TV-code pairing (`hotkeys.js`):

1. **Pairing start (unauthenticated outbound POST):** `chattering node pair <hubUrl>` posts `{ name, mode, hardware, tags, harnesses, allowedDirs, maxAccess }` to `POST /api/v2/remote-hands/pair` (rate-limited per IP, `BEFORE_SIGN_IN`). The Hub creates an ephemeral pairing record with a human-readable code (`ABCD-EFGH`, 10-minute TTL) and an opaque high-entropy `pollSecret` (256-bit random hex, returned only to the initiating CLI).
2. **Approval (authenticated browser in Settings -> Compute Nodes):** The user opens Settings -> Compute Nodes (or follows `#remote-node-pair=CODE`), inspects the node's advertised hardware, mode, folder allowlist, and `--max-access` cap, chooses scope (`personal` or `team`, with team group allowlist), and approves.
   - Any signed-in member (non-guest) may approve a **`personal`** node; it is bound permanently to `ownerUserId = identity.user`.
   - Only a **Hub admin** (`identity.admin === true`) may approve a **`team`** node.
3. **One-time credential delivery:** The CLI polls `POST /api/v2/remote-hands/pair/poll` with `{ code, pollSecret }`. Once approved, the Hub returns the node's `chn_<64-hex>` bearer token **exactly once** and immediately clears the plaintext token from the pairing record. Subsequent polls return `410`/`expired`.
4. **Storage & authentication:**
   - The Hub stores **only** `tokenHash = sha256(token)` + `tokenPrefix` (first 10 chars for operator UI) in its hub-own registry JSON (`0o600`, atomic temp-file + rename). Plaintext tokens are never written to disk, never returned by any `GET` endpoint, and redacted by `redactSecrets()`.
   - The remote agent saves its credentials to `~/.config/chattering/remote-node.json` (`0o600`).
   - WebSocket upgrades to `/api/v2/remote-hands/ws` authenticate `Authorization: Bearer chn_...` using `crypto.timingSafeEqual` over the SHA-256 digest. Node tokens are **strictly rejected (`401`) on all regular Hub HTTP/v2 APIs** — they cannot read conversations, call `/api/settings`, or impersonate any user.
5. **Instant revocation:** `DELETE /api/v2/remote-nodes/:id` or `POST /api/v2/remote-nodes/:id/revoke` deletes the node record from the registry, immediately closes any active WebSocket with `4003 REVOKED`, and fails any active runs. `stopUser()` also calls `revokeAllForUser(userId)` so removing a departed employee instantly disconnects and revokes their personal laptop bridge(s).
6. **Hub credential stripping:** Before forwarding any `runStart` spec to a remote node, both `AgentCoordinator` and `RemoteHandsClient` strip `chatteringPort`, `chatteringToken`, `piSessionDir`, and `looseDir` (and `remote-agent.js` strips them again client-side). A remote GPU box or teammate's laptop never receives Hub-local tokens.

---

## 5. Ownership Scopes & Zero-Trust Authorization Matrix

`v2/brain/remote-hands-registry.js` enforces two strictly distinct scopes on every API route, file operation, coordinator dispatch, and delegation:

| Action | `personal` (Owner) | `personal` (Hub Admin, different user) | `personal` (Other Member) | `team` (Allowed Group Member) | `team` (Non-Member) | `team` (Hub Admin) | Guest / Walled |
|---|---|---|---|---|---|---|---|
| See in `GET /api/v2/remote-nodes` | Yes | **NO (hidden)** | **NO (hidden)** | Yes | No | Yes | **NO** |
| Inspect (`GET :id`, `capabilities`) | Yes | **403 `PERSONAL_NODE_FORBIDDEN`** | **403** | Yes | **403** | Yes | **403** |
| Run turn / read files / delegate | Yes | **403 `PERSONAL_NODE_FORBIDDEN`** | **403** | Yes | **403 `TEAM_NODE_GROUP_FORBIDDEN`** | Yes if in group or `allowEveryone` or `groups: []` | **403** |
| Pause / edit / revoke | Yes | **403 `PERSONAL_NODE_FORBIDDEN`** | **403** | No | **403** | Yes | **403** |
| Enroll / approve pairing | Yes | Yes (binds to approver, never another user) | Yes (binds to approver) | **403 `ADMIN_REQUIRED`** | **403** | Yes | **403** |

**Ironclad rule for `personal` nodes:** Neither Hub admins nor teammates may inspect, list, pause, edit, revoke, read files on, or delegate work to another person's personal laptop. Only `identity.user === node.ownerUserId` (and delegations explicitly running with that person's identity) can see or reach it.

**Team group enforcement:** When `scope === 'team'`:
- `allowEveryone: true`: any authenticated non-guest Hub member may run.
- `allowEveryone: false` with non-empty `groups: ['ml-eng']`: only users whose live Hub roster membership includes a listed group may execute (`canUseNode`), while Hub admins may manage node metadata/pause/revocation (`canManageNode`) without bypassing explicit group execution boundaries unless they are in the group.
- `allowEveryone: false` with `groups: []`: restricted to Hub admins only.

---

## 6. Laptop Companion Defense-in-Depth (`v2/hands/remote-agent.js`)

Because a laptop holds private personal data, `RemoteNodePolicyGuard` enforces three independent **client-side** guarantees on the laptop itself — holding even if the Team Hub is compromised or bugs out:

1. **Fail-Closed Folder Allowlist (`--allow-dir`):**
   - In `--mode laptop`, starting with zero `--allow-dir` directories **denies all path-bearing RPCs and runs by default** (fail-closed).
   - Every path (`cwd`, `path`, `dir`, `relPath`, `paths[]`, `sessionPath`, `root`) is canonicalized via `resolveCanonicalPath()`: resolves relative segments, walks up to the deepest existing ancestor, calls `fs.realpathSync()` on that ancestor, and rejoins the remaining tail.
   - This defeats `..` traversal, prefix collisions (`/projects/app` vs `/projects/app-secret`), symlinks pointing outside allowed dirs, AND writes to **non-existent files inside symlinked subdirectories**!
   - `scope: 'repo'` on `filesList`/`filesSearch`/`gitDiff` is automatically clamped to `'cwd'` if the enclosing `.git` root lives outside the allowlist.
   - `projectsList` and `foldersBrowse` filter/clamp results strictly to allowed directories.
2. **Client-Side Access Ceiling (`--max-access look|ask|full`):**
   - On `runStart`, `spec.accessMode` is clamped downward (`clampAccessMode(requested, maxAccess)`): a compromised Hub requesting `accessMode: 'full'` against a `--max-access look` laptop is silently clamped to `'look'` before reaching `v2/hands/worker.js`.
   - Direct mutating/execution RPCs (`filesWrite`, `goalVerifyCommand`, `ensureLooseDir`, `harnessAuthStart`, `cgRunTransform`, etc.) are hard-rejected client-side with `403 ACCESS_CLAMPED_READ_ONLY` under `look` and `403 ACCESS_CLAMPED_REQUIRES_APPROVAL` under `ask`.
   - `discover` capability flags are also rewritten client-side so the UI accurately disables disallowed Freedom modes.
3. **Instant Local Pause Switch & Companion Unification:**
   - The agent exposes a local owner-only Unix domain socket (Linux/macOS, `0o600` inside `~/.config/chattering/remote-node.sock`) or Windows named pipe (`\\.\pipe\chattering-remote-node-...`).
   - `chattering node pause` / `resume` / `status` talks directly to the local daemon without needing the Hub.
   - When paused (locally OR from Hub), new `runStart` and mutating/file RPCs immediately fail with `409 NODE_PAUSED` while the WebSocket stays paired and healthy; local pause state is synced live to the Hub (`pause_state` frame).
   - `hotkeys-device.js` includes an opt-in companion hook (`--with-remote-hands` / `CHATTERING_LAPTOP_BRIDGE=1`) plus `remote-hands:status|pause|resume` socket commands so a single laptop daemon can unify hotkeys, audio capture, and opt-in remote execution.

---

## 7. Explicit Security Trade-Offs & Wave 2 Notes

Every distributed security boundary has explicit edges worth documenting clearly:

1. **Harness-Internal Filesystem Confinement (Trade-Off):**
   - `RemoteNodePolicyGuard` strictly enforces `--allow-dir` on all RPC inputs (`cwd`, file ops, git diff, session reads) and clamps `accessMode` (`look`/`ask`/`full`) passed into `v2/hands/worker.js`.
   - **Limitation:** Once an external CLI harness (e.g., `claude`, `codex`, `pi`) is launched in `full` mode inside an allowed `cwd`, a bash tool executed by that harness runs with the laptop user's normal OS user privileges unless wrapped in an OS sandbox (`bubblewrap` / `sandbox-exec` / container).
   - **Mitigation today:** Laptop mode defaults to `--max-access ask` (or `look` for read-only review), keeping every shell/write tool behind approval or disabled; operators needing hard OS-level confinement on shared servers should run `chattering node start --mode server` inside a dedicated OS user or container.
   - **Wave 2 path:** Wrap spawned harness processes on Linux (`bwrap --ro-bind / / --bind <allow-dir> <allow-dir>`) and macOS (`sandbox-exec`) when `--allow-dir` is active.
2. **Transport Security (`ws://` vs `wss://`):**
   - The bridge accepts `ws://` for local development/testing and `wss://` for production. Production deployments behind a reverse proxy or Chattering's built-in TLS listener MUST terminate TLS (`wss://`) because bearer tokens ride in the HTTP Upgrade `Authorization` header.
   - **Wave 2 path:** Add a CLI default refusing plaintext `ws://` for non-loopback hosts unless `--insecure-ws` is passed, and optionally upgrade to Ed25519 challenge-response or mTLS device certificates.
3. **In-Memory Pairing State & Single-Hub Assumption:**
   - Pairing codes are short-lived (10 min) and held in Hub memory; active WebSocket connections terminate on the Hub process. This matches Chattering's single-node startup Hub architecture cleanly with zero external Redis/broker dependency.
4. **Hub-Side Files & Artifacts:**
   - Remote runs strip Hub-local `chatteringPort`/`chatteringToken` so remote agents do not silently call back into Hub-local MCP endpoints with Hub owner credentials.
   - **Wave 2 path:** Issue per-run scoped, short-lived capability tokens tied to the requesting user's identity if remote agents need to invoke Hub-side MCP tools (like `artifact`, `records_search`, or `delegate`) over HTTPS.
5. **Group Membership Freshness:**
   - `RemoteHandsRegistry` checks live group membership via `resolveUser(userId)` on every request rather than caching stale group claims, so removing a user from `ml-eng` revokes team GPU access immediately. Pairing this with Wave 2 SSO/SCIM group sync (`Mission 2`) requires zero changes to the registry interface.
