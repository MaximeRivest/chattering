# 121 · Standardized Cloud Project Environments

**Status:** Implemented (Wave 1 · Mission 4)  
**Scope:** Reproducible, isolated, team-standardized compute workspaces for Chattering conversations, runs, and delegations.

---

## 1. Why Standardized Cloud Project Environments

When a startup team shares an AI workspace on a central Hub, running agents against ad-hoc developer laptops creates toolchain drift ("works on my machine"), breaks parallel agent workflows, and blocks teammate handoffs when someone closes their lid.

Standardized Cloud Project Environments invert the default:
- **Project recipes live in git** (`.chattering/env.json`, `.devcontainer/devcontainer.json`, `.devcontainer.json`, `Dockerfile`, or `flake.nix`) so every engineer and automated workflow executes in the exact same toolchain and resource envelope.
- **Workspaces are isolated per task/person** via clean git worktrees (or local clones when a shared repo's `.git` is read-only) wrapped in container or Linux namespace (`bwrap`) isolation.
- **Local laptops remain an optional escape hatch** via the unified `executionTarget` contract shared with Remote Hands Bridge (Mission 5).

---

## 2. Architecture & Trust Boundaries

The subsystem strictly obeys Chattering's actor & disk-ratchet separation (`design/106`):

```
Browser (project-env-ui.js / project-env.css)
   │  HTTPS /api/project-envs/*  (policy.js: member + ACCOUNT_ROUTES: theirs)
   │  HTTPS /api/v2/*            (executionTarget: { kind: 'project-env', ... })
   ▼
Hub Control Plane (ZERO user-path fs / child_process)
   ├── project-env.js          Pure recipe discovery, JSONC parser, validator,
   │                           fingerprinter, and CLI arg builders (0 fs/cp)
   ├── project-env-vault.js    Hub-owned AES-256-GCM 0600 secrets store
   ├── project-env-manager.js  Hub-owned SQLite state machine, idle reaper,
   │                           privilege approvals, driver orchestration
   ├── project-env-routes.js   HTTP API & RBAC enforcement
   └── v2/brain/v1-bridge.js + coordinator.js
                               Resolves executionTarget, auto-wakes sleeping
                               workspaces, pins `running`, injects runtime env
   │
   │  Node IPC (per-person OS account via account-manager createHost)
   ▼
Hands Worker (v2/hands/worker.js -> v2/hands/project-env-ops.js)
   ├── Symlink-confined recipe/lockfile scanner (`realpath` inside repo root)
   ├── Hook-disabled git worktree / non-destructive temp-index snapshot engine
   ├── `docker` / `podman` hardened container driver
   └── `worktree-bwrap` Linux namespace & mount sandbox driver (+ Nix flake)
```

### Key Architectural Invariants
1. **Hub never executes user build/setup code directly.** Every file read from a project directory, every git worktree/snapshot operation, and every `bwrap`/`docker`/`podman` invocation executes inside the requester's `v2/hands/worker.js` process behind their OS account walls.
2. **Git hooks are disabled on automated workspace ops.** Every automated git call passes `-c core.hooksPath=/dev/null` so an untrusted repository cannot execute code on the host during checkout or snapshot.
3. **Secrets never enter git, container image layers, CLI argv, or API responses.**
   - Recipes may declare `requiredSecrets: ["NAME", ...]` only; inline secret values or secret maps in `.chattering/env.json` / `devcontainer.json` are rejected at validation time.
   - Secrets are encrypted at rest in `DATA_DIR/project-envs/secrets.enc.json` (`0600`) using AES-256-GCM with a per-entry 96-bit IV and AAD bound to `chattering-project-env-secret:v1:<projectId>:<name>` (preventing cross-project ciphertext transplant).
   - Container runs receive secrets via an ephemeral `0600` `--env-file` deleted immediately after `run`/`exec` returns — never via `-e KEY=VAL` on argv (visible in `ps`) and never via `--build-arg` (baked into OCI layers).
   - Setup and runtime logs pass through `redactSecrets()` before persistence or HTTP delivery.
   - `GET`/`POST`/`PUT` `/api/project-envs/secrets` are strictly write-only: responses contain only names, masked placeholders (`••••••••`), and audit timestamps.

---

## 3. Recipe Discovery, Normalization & Fingerprinting

Discovery inspects files in strict priority order:

| Priority | Source | Format & Behavior |
|---|---|---|
| 1 | `.chattering/env.json` | Native JSON/JSONC spec: `image`, `dockerfile`, `buildContext`, `buildArgs`, `nix`, `setupCommands`/`postCreateCommand`, `env`, `requiredSecrets`, `forwardedPorts`, `resources`, `idleTimeoutMinutes`, `cacheMounts`, `networkMode`, `privileged`, `capabilities` |
| 2 | `.devcontainer/devcontainer.json` | Standard Devcontainer JSONC (comments & trailing commas preserved safely); `build.dockerfile` and `build.context` resolve relative to `.devcontainer/` |
| 3 | `.devcontainer.json` | Root Devcontainer JSONC |
| 4 | `Dockerfile` | Container build fallback (`buildContext: '.'`) |
| 5 | `flake.nix` | Nix flake fallback (`driver: 'worktree-bwrap'`) |
| 6 | *(none)* | Clean `default` worktree+bwrap fallback so any repo works out of the box |

### Deterministic Fingerprinting
`computeEnvFingerprint()` hashes canonical sorted JSON of the normalized spec + recipe/Dockerfile/flake file contents + present lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lockb`, `flake.lock`, `Cargo.lock`, `go.sum`, `uv.lock`, `poetry.lock`, `requirements.txt`, `Gemfile.lock`) using SHA-256:
- `buildFingerprint` (first 12 hex chars -> image tag `chattering-env-<slug>:<shortHash>`) drives build/image caching.
- `fingerprint` binds admin privilege approvals so **any edit to the recipe automatically invalidates prior privilege approvals**.

### Strict Security Validation
`discoverProjectEnvFromFiles()` rejects:
- **Path traversal** (`..`, absolute paths, NUL bytes, backslashes) in `dockerfile`, `buildContext`, `nix.flake`, `nix.shell`, or devcontainer relative paths escaping repo root.
- **Unsafe volume/mount escapes** (`docker.sock`, `podman.sock`, host bind mounts, system targets `/`, `/etc`, `/proc`, `/sys`, `/root`, `/var/run`).
- **Unsafe `runArgs`** (`--pid=host`, `--ipc=host`, `--uts=host`, `--device`, `-v`/`--volume`/`--mount`, `--security-opt=seccomp=unconfined`, `--security-opt=apparmor=unconfined`, unrecognized raw flags).
- **Privilege escalation without explicit admin approval** (`privileged: true`, `networkMode: 'host'`, `capabilities`/`capAdd`, `--privileged`, `--net=host`, `--cap-add`, `--user=root`).
- **Inline secrets in git** (key-value `secrets` maps, `secretValues`, or high-confidence secret patterns in `env`/`buildArgs`).
- **Reserved environment overrides** (`PATH`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`, `NODE_OPTIONS`, `BASH_ENV`, `SHELL`, `HOME`, `CHATTERING_TOKEN`, `CHATTERING_ENV_VAULT_KEY`, etc.).
- **Out-of-bounds resources & privileged ports** (`cpuCores` 0.25–64, `memoryMb` 128–262144, `diskGb` 1–1000, `pidsLimit` 16–32768, `idleTimeoutMinutes` 1–1440, `forwardedPorts` 1024–65535).

---

## 4. Runtime Driver Matrix

| Driver | Isolation Mechanism | Image/Toolchain | Port Forwarding | Resource Caps | Best For |
|---|---|---|---|---|---|
| `docker` | OCI container + isolated git worktree, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--user uid:gid`, `--pids-limit`, `--memory`, `--cpus`, scoped cache mounts | Builds/caches by `chattering-env-<slug>:<fp12>` or pulls image | Loopback-only (`127.0.0.1:<ephemeral>:<port>`) | Enforced by Docker cgroups | Standard startup cloud Hub servers running Docker |
| `podman` | Same hardened flags + `--userns=keep-id` for rootless UID mapping | Builds/caches by fingerprint or pulls image | Loopback-only (`127.0.0.1:<ephemeral>:<port>`) | Enforced by Podman cgroups v2 | Rootless / unprivileged Hub hosts (Mission 1 synergy) |
| `worktree-bwrap` | Isolated git worktree (or `--local` clone fallback) + Linux `bwrap` (`--ro-bind / /`, `--unshare-pid`, `--die-with-parent`, `--new-session`, `--tmpfs /tmp`, writable worktree only) | Host toolchain / optional Nix flake | N/A (local worktree) | OS account/cgroup limits | Lightweight zero-daemon hosts, NixOS workstations, fast CI/tests |
| `mock` | In-memory deterministic stub (explicit opt-in only) | Deterministic stub | Synthetic mappings | Recorded | Fast unit tests |

---

## 5. Lifecycle State Machine, Auto-Sleep & Non-Destructive Forking

```
creating ──► ready ◄──► running
   │           │  ▲        │
   │           ▼  │        │
   │        sleeping       │
   │           │           │
   │           ▼           │
   │         waking ───────┘
   │           │
   ▼           ▼
 error ◄─── stopped
   │
   ▼
destroyed (terminal)
```

- **Per-workspace serialization:** Every mutating operation acquires an in-process per-workspace lock so concurrent `wake`, `sleep`, `fork`, and `destroy` calls never race.
- **Auto-sleep & running pins:** The background idle reaper checks `ready` workspaces past `idleTimeoutMinutes` and transitions them to `sleeping` (stopping container compute while preserving the git worktree, branch, and uncommitted edits on disk). Active agent turns call `markWorkspaceRunning(wsId, runId)` and release on settle so turns are never interrupted mid-flight.
- **Transparent wake-on-use:** When a conversation or command targets a `sleeping` workspace, `ensureWorkspaceReady()` transitions `sleeping -> waking -> ready` transparently before launching the agent run.
- **Non-destructive handoff & forking:** When Teammate B forks Teammate A's conversation or workspace, `snapshotCheckout()` captures BOTH committed edits AND uncommitted/untracked files via a temporary `GIT_INDEX_FILE` (`read-tree` -> `add -A` -> `write-tree` -> `commit-tree` -> `refs/chattering-envs/snapshots/<wsId>/<ts>`). Teammate A's working tree and git index remain completely untouched, while Teammate B receives a fresh isolated workspace checked out at that exact snapshot commit.
- **Crash recovery & orphan cleanup:** On Hub boot, `creating`/`waking` workspaces interrupted mid-flight transition cleanly to `error` with recovery guidance, `running` transitions to `ready`, and `reconcileOrphans()` sweeps any `chattering.managed=true` containers left behind by a hard crash.

---

## 6. Unified `executionTarget` Contract (Shared With Mission 5)

Exported from `v2/protocol/schema.js` and `project-env.js`:

```ts
type ExecutionTarget =
  | { kind: 'local' }
  | { kind: 'project-env'; envId?: string; workspaceId?: string; projectPath?: string }
  | { kind: 'remote-node'; nodeId: string; cwd?: string };
```

- Stored cleanly in `conversation.meta.executionTarget` (no breaking SQLite schema migrations).
- Accepted on `POST /api/v2/conversations`, `PATCH /api/v2/conversations/:id`, `POST /api/v2/delegations`, and `sendProgrammatic()`.
- Passed through `AgentCoordinator._launchRun()` into `hands.startRun(spec)` so Mission 4 handles `project-env` preparation/waking/secret-injection while Mission 5 composes seamlessly on `remote-node`.

---

## 7. Authorization Model

- `policy.js`: `/api/project-envs` and `/api/project-envs/*` require `member` level (`ACCOUNT_ROUTES`: `'theirs'`); guests are denied at the policy gate.
- **Members** can inspect recipes, view masked secret status (never plaintext), launch workspaces for projects they have `act` access to, control their own workspaces, and fork any visible teammate workspace in a shared project.
- **Project owners & admins** can create/update/delete project dev secrets.
- **Admins (owner tier)** alone can approve or revoke privileged container options (bound to exact `(projectId, fingerprint)`).

---

## 8. Explicit Trade-Offs & Wave 2 Notes

1. **Host-side agent CLI vs. in-container agent CLI:** In Wave 1, AI harnesses (`pi`, `claude`, `codex`, `agy`, `muse`) execute in the person's isolated Hands worker pointed at the workspace's isolated git worktree (`cwd`) with project env/secrets injected, while container/bwrap setup and `/exec` commands run inside the container/bwrap sandbox. Running the agent binary itself inside the container requires shipping/mounting harness binaries + auth sockets into arbitrary base images; keeping the harness on the Hands boundary while mounting the worktree into the container gives immediate 5-harness compatibility with zero base-image coupling. Wave 2 can add an optional `execInContainer` tool bridge for agent bash calls.
2. **Container disk quotas (`diskGb`):** Docker/Podman `--storage-opt size=` only works on XFS with `pquota` (overlay2) or ZFS/Btrfs backing filesystems and fails on ext4. Rather than crashing startup on ext4 hosts, `diskGb` is validated and recorded in workspace metadata/UI; enforcing hard per-workspace disk quotas is a host storage-driver deployment concern documented for Wave 2's 15-minute deploy scripts.
3. **Container fallback (`allowDriverFallback`):** When a project specifies a `Dockerfile`/`image` on a host where Docker/Podman is absent or stopped, `driver: 'auto'` falls back to `worktree-bwrap` with an explicit warning banner rather than blocking all work; requesting an explicit `driver: 'docker'` or `driver: 'podman'` fails honestly with `409 DRIVER_UNAVAILABLE`.
4. **KMS / Vault key rotation (Wave 2):** The secrets vault already accepts `CHATTERING_ENV_VAULT_KEY` (64-char hex) for systemd `LoadCredential=` / external KMS injection; Wave 2 can add online key-version rotation and SSO group-based project ownership mapping.
