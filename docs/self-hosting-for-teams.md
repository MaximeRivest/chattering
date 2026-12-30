# Self-Hosting Chattering for Startups & Teams

*Chattering by Rockfrog · Operator & Founder Guide*

This guide takes you from a fresh Linux server to a multi-user, HTTPS-protected **Chattering Team Hub** with company SSO, pooled AI keys with mid-run spend caps, reproducible cloud workspaces, optional GPU servers and opt-in laptop bridges, official Slack/GitHub/email connectors, voice/meetings, instant offboarding, audit logs, online backups, and drained upgrades.

Everything here is written for **3 to 50 people** sharing one self-hosted Hub. Every command, environment variable, route, and button label matches the live codebase.

---

## Contents

1. [Architecture & Mental Model](#architecture--mental-model)
2. [Step 1 — Launch Your Team Hub (15 Minutes)](#step-1--launch-your-team-hub-15-minutes)
3. [Step 2 — First Sign-In & Team Setup Wizard](#step-2--first-sign-in--team-setup-wizard)
4. [Step 3 — Company AI Gateway, Budgets & Personal Tool Credentials](#step-3--company-ai-gateway-budgets--personal-tool-credentials)
5. [Step 4 — Standardize Project Environments (Default Cloud Compute)](#step-4--standardize-project-environments-default-cloud-compute)
6. [Step 5 — Plug In GPU Servers & Optional Laptop Bridges (Zero SSH)](#step-5--plug-in-gpu-servers--optional-laptop-bridges-zero-ssh)
7. [Step 6 — Connect Company Slack, GitHub, Email & Safe Team Automations](#step-6--connect-company-slack-github-email--safe-team-automations)
8. [Step 7 — Voice, Meetings & Semantic Search (Day-1 Cloud → Day-30 Own GPU)](#step-7--voice-meetings--semantic-search-day-1-cloud--day-30-own-gpu)
9. [Step 8 — Day-2 Operations: Offboarding, Audit Logs, Backups & Upgrades](#step-8--day-2-operations-offboarding-audit-logs-backups--upgrades)
10. [Security Prerequisites & Honest Trade-Offs](#security-prerequisites--honest-trade-offs)
11. [Appendix — Try the Whole Stack Locally in 5 Minutes](#appendix--try-the-whole-stack-locally-in-5-minutes)

---

## Architecture & Mental Model

A team Chattering deployment has **three clean layers**:

```text
                        HTTPS / WSS (Caddy · ports 80 & 443)
                                         │
┌────────────────────────────────────────▼────────────────────────────────────────┐
│ 1. TEAM HUB ("Brain") — single Node.js + SQLite WAL server                     │
│    • OIDC SSO, group sync, instant offboarding, append-only audit log          │
│    • Company AI Gateway (short-lived cgw_ grants, live budgets & breakers)     │
│    • Write-only encrypted vaults (AI keys, personal tool creds, dev secrets)   │
│    • Two-lane Signals (strict wall: Personal Private vs. Team Shared)          │
└──────────┬──────────────────────────────┬────────────────────────────┬──────────┘
           │                              │                            │
           ▼                              ▼                            ▼
┌─────────────────────┐      ┌──────────────────────────┐    ┌────────────────────┐
│ 2. COMPUTE ("Hands")│      │ 2b. REMOTE HANDS (opt.)  │    │ 3. AI SERVICES     │
│                     │      │  outbound WSS, zero SSH  │    │                    │
│ • Cloud Project     │      │ • Shared GPU/build box   │    │ • Day 1 (0 GPUs):  │
│   Envs (Docker /    │      │   (--mode server, team)  │    │   OpenAI, Deepgram │
│   Podman / bwrap)   │      │ • Opt-in Laptop bridge   │    │   ElevenLabs       │
│ • Per-person POSIX  │      │   (--mode laptop, only   │    │ • Day 30 (1 GPU):  │
│   OS accounts       │      │    the owner can see it) │    │   deploy/gpu-      │
│   (bare-metal VM)   │      │                          │    │   services/        │
└─────────────────────┘      └──────────────────────────┘    └────────────────────┘
```

### Choose Your Hub Topology First

Before launching, pick the isolation model that fits your team:

| Topology | Setup Time | Isolation Model | Best For |
|---|---:|---|---|
| **Path A: Docker Compose + Caddy** (`deploy/server/docker-compose.yml`) | ~5–15 min | Non-root container user (`chattering`, UID 990, `cap_drop: ALL`) + `isolation: per-person` + `provisioningMode: workspace-only` + Cloud Project Envs + Remote Hands | Fastest cloud VM deploy; zero host package management; teams running workspaces in containers/bwrap |
| **Path B: Bare-Metal / Linux VM systemd** (`deploy/server/install-server.sh`) | ~10–15 min | Full **Unprivileged Hub** (`CHATTERING_UNPRIVILEGED_HUB=1`): dedicated `chattering` system user, root-owned `/usr/local/bin/chattering-as`, per-person Linux OS accounts (`%chattering-people`) | Strict OS-level multi-tenant filesystem walls where the Hub process itself cannot read any `/home/*` directory |
| **Path C: One-Paste Cloud-Init** (`deploy/server/cloud-init.yaml`) | ~5 min hands-off | Same as Path B + UFW firewall + daily verified `chattering-backup.timer` | Fresh Ubuntu 24.04 AWS EC2, GCP Compute Engine, or Hetzner Cloud VMs |

> **Honest distinction:** Inside Docker Compose (`CHATTERING_UNPRIVILEGED_HUB=0`), an unprivileged container (`no-new-privileges:true`) cannot invoke host `sudo chattering-as` across Linux users. Docker isolates Hub state from host homes and isolates per-person work through Cloud Project Environments and Remote Hands. If you want hard Linux kernel UID walls per employee on the Hub host itself, choose **Path B** or **Path C**.

---

## Step 1 — Launch Your Team Hub (15 Minutes)

### Prerequisites (All Paths)

- A Linux VM or server (Ubuntu 24.04 LTS / Debian 12+, x86_64 or arm64; 2–4 vCPU and 4–8 GB RAM is plenty to start; add more RAM/CPU if you run local Docker workspaces on the Hub).
- A DNS `A` / `AAAA` record pointing your chosen hostname (for example `chattering.yourcompany.com`) to the server's public IP.
- **Firewall / Security Group ports:**
  - Open: `80/tcp` (ACME HTTP challenge + HTTPS redirect), `443/tcp` (HTTPS + WSS), `443/udp` (HTTP/3), and `22/tcp` (SSH for host ops, or private VPN).
  - **Never expose port `7433` or `7435` to the public internet.** Both paths bind internal listeners privately behind Caddy.

---

### Path A — Docker Compose + Caddy Automatic HTTPS (Fastest)

Requires Docker Engine and Docker Compose v2 on the VM.

```bash
git clone https://github.com/MaximeRivest/chattering.git
cd chattering/deploy/server
cp .env.example .env
chmod 0600 .env
```

Generate four distinct 32-byte hex vault master keys (one per encrypted Hub vault) and edit `.env`:

```bash
for k in CHATTERING_ENV_VAULT_KEY CHATTERING_SECRETS_KEY CHATTERING_AI_GATEWAY_KEY CHATTERING_CONNECTORS_KEY; do
  printf '%s=%s\n' "$k" "$(openssl rand -hex 32)"
done
```

Set the required fields in `.env`:

```ini
CHATTERING_DOMAIN=chattering.yourcompany.com
CADDY_EMAIL=ops@yourcompany.com
CHATTERING_PUBLIC_URL=https://chattering.yourcompany.com
CHATTERING_ALLOWED_HOSTS=chattering.yourcompany.com

# Recommended behind Caddy / load balancers for zero-drop drain on restart
CHATTERING_DRAIN_GRACE_MS=3000

# Vault master keys (back up .env separately in your password manager or KMS!)
CHATTERING_ENV_VAULT_KEY=<64-hex>
CHATTERING_SECRETS_KEY=<64-hex>
CHATTERING_AI_GATEWAY_KEY=<64-hex>
CHATTERING_CONNECTORS_KEY=<64-hex>

# Optional Day-1 Cloud AI Service keys (can also be added in the browser UI)
OPENAI_API_KEY=
ANTHROPIC_API_KEY=
DEEPGRAM_API_KEY=
ELEVENLABS_API_KEY=
```

Build and start the Hub and Caddy:

```bash
docker compose up -d --build
docker compose ps
```

Verify liveness and readiness on loopback, then print your one-time bootstrap owner token:

```bash
curl -fsS http://127.0.0.1:7433/health
curl -fsS http://127.0.0.1:7433/ready
docker compose exec chattering cat /var/lib/chattering/cache/lan-token
```

Expected responses:
- `/health` → `{"ok":true}`
- `/ready` → `{"ok":true,"ready":true,"draining":false,"activeRuns":0}`

---

### Path B — Bare-Metal / Linux VM systemd (`install-server.sh`, Unprivileged Hub)

`deploy/server/install-server.sh` is idempotent and targets Ubuntu, Debian, and RHEL/Fedora Linux hosts. It provisions a dedicated `chattering` system user (UID `< 1000`, `/usr/sbin/nologin`, never in `chattering-people` or `sudo`), installs Node.js 24 if needed, sets up `/var/lib/chattering/{config,data,cache,notes,people,runtime}` with `0700`/`0755` permissions and POSIX ACLs, installs root-owned `/usr/local/bin/chattering-as` (`0755`) and a `visudo`-validated `/etc/sudoers.d/chattering` rule, generates `/etc/chattering/env` (`0640 root:chattering`), writes `/etc/systemd/system/chattering.service` with `CHATTERING_UNPRIVILEGED_HUB=1`, configures Caddy with unbuffered SSE (`flush_interval -1`) and WebSocket support, and runs `scripts/hub-status.js`.

```bash
git clone https://github.com/MaximeRivest/chattering.git /opt/chattering
cd /opt/chattering

# Optional: inspect planned actions without modifying the host
sudo bash deploy/server/install-server.sh \
  --app-dir /opt/chattering \
  --hub-dir /var/lib/chattering \
  --domain chattering.yourcompany.com \
  --email ops@yourcompany.com \
  --with-caddy \
  --dry-run

# Run the real install
sudo bash deploy/server/install-server.sh \
  --app-dir /opt/chattering \
  --hub-dir /var/lib/chattering \
  --domain chattering.yourcompany.com \
  --email ops@yourcompany.com \
  --with-caddy
```

> **Optional hardening:** `install-server.sh` auto-generates `CHATTERING_ENV_VAULT_KEY` and `CHATTERING_SECRETS_KEY` in `/etc/chattering/env`. To keep *all four* vault keys external to `/var/lib/chattering` backups, also append `CHATTERING_AI_GATEWAY_KEY` and `CHATTERING_CONNECTORS_KEY` (each `openssl rand -hex 32`) plus `CHATTERING_DRAIN_GRACE_MS=3000` to `/etc/chattering/env` and run `sudo systemctl restart chattering`.

Verify service health, readiness, and unprivileged-hub status, then read your bootstrap owner token:

```bash
curl -fsS http://127.0.0.1:7433/health
curl -fsS http://127.0.0.1:7433/ready
sudo -u chattering env \
  HOME=/var/lib/chattering \
  CHATTERING_UNPRIVILEGED_HUB=1 \
  CHATTERING_HUB_DIR=/var/lib/chattering \
  CHATTERING_PEOPLE_DIR=/var/lib/chattering/people \
  CHATTERING_RUNTIME_DIR=/var/lib/chattering/runtime \
  CHATTERING_AS=/usr/local/bin/chattering-as \
  node /opt/chattering/scripts/hub-status.js
sudo cat /var/lib/chattering/cache/lan-token
```

To provision a Linux OS account for a teammate (including the owner in Unprivileged Hub mode) and grant the Hub read-only ACL access to their transcript dropbox:

```bash
sudo useradd -m -G chattering-people alice
sudo install -d -o alice -g alice -m 0750 /var/lib/chattering/people/alice/sessions
sudo setfacl -m u:chattering:rX /var/lib/chattering/people/alice /var/lib/chattering/people/alice/sessions
```

Then link `alice` in **Settings → people** (or automate this on first SSO login via `provisioningMode: os-account-helper` in Step 2).

---

### Path C — One-Paste Cloud-Init (AWS EC2 / GCP / Hetzner)

1. Open [`deploy/server/cloud-init.yaml`](../deploy/server/cloud-init.yaml) and replace `chattering.example.com` and `ops@example.com` under `/etc/chattering/bootstrap.conf`.
2. Paste the file into AWS EC2 User Data, GCP `user-data` metadata, or Hetzner Cloud-Init when creating an Ubuntu 24.04 LTS VM.
3. Wait 3–5 minutes for bootstrap to finish, then SSH in and verify:

```bash
tail -n 40 /var/log/cloud-init-output.log
sudo systemctl status chattering caddy chattering-backup.timer --no-pager
curl -fsS http://127.0.0.1:7433/health && echo ""
curl -fsS http://127.0.0.1:7433/ready && echo ""
sudo cat /var/lib/chattering/cache/lan-token
```

Cloud-init automatically enables UFW (allowing only `22/tcp`, `80/tcp`, `443/tcp`, `443/udp`) and installs `chattering-backup.timer` running daily verified online backups at `03:15 UTC`.

---

## Step 2 — First Sign-In & Team Setup Wizard

1. Open `https://chattering.yourcompany.com` in your browser.
2. Paste the bootstrap owner token from Step 1 into the **token** field and click **open Chattering**. (A browser cookie keeps you signed in; if you are running on bare-metal Unprivileged Hub, link your own OS account under **Settings → people** right after configuring Team settings.)
3. Open **Settings** (press `,` or click your initials) and select **team** in the left navigation.

At the top of **Settings → team**, the **Deployment & readiness checklist** inspects six live items:
- `Public domain & HTTPS`
- `Hub & tenant isolation`
- `Company SSO (OIDC)`
- `AI model providers & auxiliary services`
- `Cloud project environments`
- `Backups & SQLite WAL health`

### Configure Your Identity Provider (OIDC)

In the **Team setup wizard** card:

1. **Public HTTPS URL:** Confirm `https://chattering.yourcompany.com` (pinned automatically if `CHATTERING_PUBLIC_URL` is set in env).
2. Click **Copy** beside **OIDC Redirect URI** (`https://chattering.yourcompany.com/auth/sso/callback`) and register it as a Redirect URI in your IdP:
   - **Google Workspace:** Google Cloud Console → APIs & Services → Credentials → OAuth 2.0 Client ID (Web application). Issuer URL: `https://accounts.google.com`.
   - **Okta:** Admin Console → Applications → OIDC Web Application. Issuer URL: `https://<your-org>.okta.com/oauth2/default` (or your custom auth server).
   - **Microsoft Entra ID:** App registrations → Web redirect URI. Issuer URL: `https://login.microsoftonline.com/<tenant-id>/v2.0`.
   - **Keycloak / Authentik:** Standard OIDC client with `openid email profile` scopes and group claim mapping.
3. Fill in the wizard fields:
   - **Tenant isolation:** Select **Per-person walls (sandboxed non-admins)**.
   - **Default monthly limit ($ est.):** Optional baseline monthly spend cap (you can refine daily/monthly/project/group budgets in Step 3).
   - **SSO button label:** e.g. `Acme SSO`.
   - **OIDC issuer URL**, **Client ID**, and **Client secret** (leave secret blank only for PKCE public clients).
   - **Allowed email domains:** e.g. `yourcompany.com` — **strongly recommended** so external IdP accounts cannot sign in.
   - **Session lifetime (hours):** Default `12` (1–720).
   - **Groups claim name:** Default `groups` (must match the claim your IdP emits in ID tokens).
   - **Admin groups:** Comma-separated IdP group names that receive Chattering `admin` tier (e.g. `chattering-admins, ops`).
   - **SSO provisioning mode:**
     - `workspace-only` *(default)* — Recommended for Docker Compose / Cloud Project Envs. Teammates sign in immediately and work inside isolated Cloud Project Envs or personal laptop bridges without needing a host Linux account.
     - `manual-link` — Provisions the user in the roster with an amber `OS account needed` badge until an admin links their Linux account in **Settings → people**.
     - `os-account-helper` — Runs a root-vetted absolute executable (`OS provisioning helper path` or `CHATTERING_OS_PROVISION_HELPER`) via `execFile` (no shell, 15s timeout), piping `{ action: "provision", userId, name, email, groups, sub, issuer }` on stdin and reading `{ ok: true, account, models }` on stdout.
   - Check **Auto-provision new teammates on first SSO sign-in**.
   - Keep **Sync OIDC groups claim into Chattering team groups on every sign-in** checked (this automatically keeps GPU node group policies and team signal visibility in sync with your IdP).
   - Check **Enable OIDC Back-Channel Logout endpoint** and register `https://chattering.yourcompany.com/auth/sso/backchannel-logout` in your IdP if it supports RFC 8936 Back-Channel Logout (Okta, Keycloak, Authentik, Entra ID).
4. Click **Test SSO Discovery**. Chattering performs a live uncached fetch of `<issuer>/.well-known/openid-configuration` AND validates the signing keys from `jwks_uri` (`RS256/384/512`, `PS256/384`, `ES256/384`, `EdDSA`).
5. Once discovery reports green (`✓ ... signing key(s)`), click **Save Team Configuration**.

Verify by opening a private browser window to `https://chattering.yourcompany.com` — your SSO button (`Sign in with Acme SSO`) should appear immediately.

---

## Step 3 — Company AI Gateway, Budgets & Personal Tool Credentials

Chattering cleanly separates **company-funded model keys** (managed by admins, never exposed to workspaces) from **personal work tool tokens** (owned strictly by each engineer, invisible even to Hub admins).

### Part A — Admin: Pooled Company Keys & Circuit Breakers

Open **Settings → company AI gateway**.

1. **Add pooled company providers** under **Pooled company AI providers**:
   - Choose a **Provider type**: `Anthropic`, `OpenAI`, `Google Gemini API`, `Google Vertex AI`, `OpenRouter`, `AWS Bedrock (Compatible)`, `OpenAI-Compatible Endpoint` (LiteLLM, Azure OpenAI, vLLM, Groq, Ollama), or `Anthropic-Compatible Endpoint`.
   - Confirm **Provider ID** (e.g. `anthropic`, `openai`), **Display label**, **Default model (optional)**, and **Upstream Base URL**.
   - Paste the **Company API Key** (encrypted at rest with AES-256-GCM in `DATA_DIR/ai-gateway/providers.enc.json`, mode `0600`, write-only).
   - Click **Test connection** to verify upstream auth before saving, then click **Save provider**.
   - On saved provider rows, you can re-verify any time with **Test**, rotate keys with **Edit / Rotate**, or delete with **Remove**.

2. **Choose a billing coexistence mode and budgets** under **Billing mode & multi-dimensional budgets**:
   - **Default billing mode:**
     - `BYO personal subscriptions (off)` (`byo-own`) — Default on fresh installs; people use their own local harness logins.
     - `Hybrid (company pool + personal BYO)` (`hybrid`) — Routes allowed providers through the company gateway while still permitting personal subscriptions (useful when some engineers have personal Claude/ChatGPT/Antigravity plans).
     - `Company pool only (all 5 harnesses)` (`company-pool`) — Routes all five harnesses (`pi`, `claude`, `codex`, `agy`, `muse`) through the Company AI Gateway and suppresses personal BYO overrides where supported.
   - Set **Company daily cap (USD)**, **Company monthly cap (USD)**, **Default person daily (USD)**, **Default person monthly (USD)**, **Default project daily (USD)**, and **Default project monthly (USD)**, then click **Save budgets & billing policy**.
   - *Per-group, per-person, and per-project budget overrides* are also enforced by the gateway and configurable via `PUT /api/ai-gateway/budgets` (and per-person monthly limits can be edited directly in **Settings → team**).

3. **Tune runaway protection** under **Mid-run circuit breakers**:
   - Keep **Enable live mid-run circuit breakers & runaway-loop protection** checked.
   - Defaults are sensible starting rails: **Soft warning (%)** `80`, **Max single-run USD** `15`, **Max calls per run** `120`, **Max calls / minute / run** `30`, **Identical errors cutoff** `5`, **Identical requests / min** `8`.
   - Click **Save circuit breakers**.

> **How key isolation works:** When an agent run starts, the Hub mints a short-lived, memory-only scoped token (`cgw_<48-char base64url>`, 288 bits of entropy) bound to `(userId, projectId, groups, runId, harness, allowedProviders)`. Only that `cgw_...` placeholder enters the agent's environment. The Hub's loopback gateway swaps `cgw_...` for the real company key in memory, streams SSE/WebSocket responses with zero buffering, records token spend synchronously in `DATA_DIR/ai-gateway/spend.db`, aborts runaway turns with HTTP `429`, and revokes the grant the instant the run ends. Raw provider keys never touch a sandbox, worktree, container, log, or HTTP response.

When non-admin teammates visit **Settings → company AI gateway**, they see a clean read-only **Your budget standing** view (daily/monthly bars, single-run cap, and assigned providers) — never company keys or other people's spend.

### Part B — Every Teammate: Private Tool Credentials & Git Identity

Each engineer opens **Settings → my tool credentials** once:

1. Under **Git author identity**, enter your **Git user.name** and **Git user.email** and click **Save git identity**. Chattering injects `GIT_AUTHOR_*` and `GIT_COMMITTER_*` into your isolated runs so every commit and PR carries your real authorship.
2. Under **Your personal work tokens**, add tokens for the tools you use:
   - `GitHub PAT / OAuth Token` (`GH_TOKEN`, `GITHUB_TOKEN`)
   - `GitLab Personal Access Token` (`GITLAB_TOKEN`, `GL_TOKEN`)
   - `Linear Personal API Key` (`LINEAR_API_KEY`)
   - `Jira Personal Token` (`JIRA_API_TOKEN`, plus email & base URL)
   - `MCP Bearer Token` (custom safe env var name, e.g. `MCP_BEARER_NOTION`)
   - Click **Save personal credential**.

> **Hard privacy guarantee:** Personal tool credentials are encrypted with per-user AES-256-GCM AAD (`chattering-ai-gateway:v1:person:<userId>:<toolKind>:<credId>`). The `/api/tool-credentials` API is strictly write-only and unconditionally bound to the signed-in caller — **even a Hub administrator** attempting to inspect or request another user's credentials receives `403 PERSONAL_CREDENTIALS_PRIVATE`.

---

## Step 4 — Standardize Project Environments (Default Cloud Compute)

Instead of "works on my laptop," commit your project's build environment in git so every teammate and every background automation runs in the exact same toolchain.

### 1. Add `.chattering/env.json` to Your Repository

Chattering discovers project environment recipes in strict priority order:
1. `.chattering/env.json` *(native JSON/JSONC spec)*
2. `.devcontainer/devcontainer.json`
3. `.devcontainer.json`
4. `Dockerfile`
5. `flake.nix`
6. *(None)* — automatic clean `worktree-bwrap` fallback so every repo works immediately.

Drop a `.chattering/env.json` in your repo root (comments and trailing commas are supported):

```jsonc
{
  "name": "Acme Web App",
  "driver": "auto",                     // "auto" | "docker" | "podman" | "worktree-bwrap"
  "image": "node:24-bookworm-slim",     // or use "dockerfile": "Dockerfile", "buildContext": "."
  "setupCommands": [
    "npm ci"
  ],
  "env": {
    "NODE_ENV": "development",
    "APP_REGION": "us-east-1"
  },
  // Declare NAMES only — inline secret values in git are rejected!
  "requiredSecrets": [
    "STAGING_API_KEY",
    "DATABASE_URL"
  ],
  "forwardedPorts": [
    { "port": 3000, "label": "web", "protocol": "http" }
  ],
  "resources": {
    "cpuCores": 2,
    "memoryMb": 4096,
    "diskGb": 20,
    "pidsLimit": 512
  },
  "cacheMounts": [
    { "name": "npm-cache", "target": "/workspace/.npm-cache" }
  ],
  "idleTimeoutMinutes": 30,
  "networkMode": "bridge"               // "bridge" | "none" | "host" (host requires admin approval)
}
```

**Security rails enforced automatically on recipes:**
- Inline secrets in `env` or `buildArgs` (or a key/value `secrets` map) are rejected at validation time.
- Host bind mounts, `docker.sock` / `podman.sock`, path traversal (`..`), and reserved env overrides (`PATH`, `LD_PRELOAD`, `NODE_OPTIONS`, `CHATTERING_TOKEN`, etc.) are rejected.
- Any privileged option (`privileged: true`, `networkMode: "host"`, `capabilities`) is blocked until a Hub admin clicks **Approve for `#<shortHash>`** on the Environment card — and that approval is cryptographically bound to the recipe's SHA-256 fingerprint, so editing the recipe invalidates prior approval automatically.
- Container runs drop all Linux capabilities (`--cap-drop=ALL`), enable `--security-opt=no-new-privileges:true`, bind forwarded ports to `127.0.0.1` only, and disable git hooks (`core.hooksPath=/dev/null`, `core.fsmonitor=false`, `core.sshCommand=/bin/false`, `protocol.ext.allow=never`).

### 2. Configure Write-Only Project Dev Secrets

1. Open your project's **Project Overview** page in Chattering and locate the **environment** card.
2. Confirm the detected recipe pill (e.g. `.chattering/env.json`, `#<fingerprint>`) and available runtime driver (`docker`, `podman`, or `worktree-bwrap`).
3. Expand **Project dev secrets** (writable by project owners and admins):
   - Enter `SECRET_NAME` (e.g. `STAGING_API_KEY`) and **Secret value (write-only)**, then click **Save secret**.
   - Secrets are encrypted at rest in `DATA_DIR/project-envs/secrets.enc.json` (`0600`), never returned in plaintext over HTTP, redacted from workspace logs, and passed to containers via an ephemeral `0600` `--env-file` deleted immediately after invocation (never on CLI `argv` and never via `--build-arg`).

### 3. Launch, Auto-Sleep, Auto-Wake & Teammate Forking

- Click **+ Launch workspace** to create an isolated git worktree + container/bwrap sandbox, then click **Open chat** to start a conversation pinned to that workspace (the composer target chip shows **`⬡ Env ▾`**).
- Every workspace and delegated subagent gets its own isolated branch/worktree.
- **Auto-sleep & auto-wake:** After `idleTimeoutMinutes` (default 30 min) with no active turn, the idle reaper stops container compute (`sleeping`) while keeping the git worktree, branch, and uncommitted edits on disk. Sending the next message transparently wakes the workspace (`sleeping → waking → ready`). You can also click **Sleep**, **Wake**, **Logs**, or **Destroy** manually on the card.
- **Non-destructive Teammate Fork:** If Teammate B wants to pick up Teammate A's half-finished branch — *including uncommitted and untracked edits* — Teammate B clicks **Fork** on Teammate A's workspace. Chattering captures a temporary `GIT_INDEX_FILE` snapshot (`refs/chattering-envs/snapshots/<wsId>/<ts>`) without touching Teammate A's checkout or index, and boots a brand-new isolated workspace for Teammate B at that exact state.

---

## Step 5 — Plug In GPU Servers & Optional Laptop Bridges (Zero SSH)

When a task needs a team GPU server, a macOS/Linux build box, or (optionally) a folder on your own laptop, Chattering's **Remote Hands Bridge** connects **outbound** over an authenticated WebSocket (`wss://<hub>/api/v2/remote-hands/ws`). **Zero SSH keys. Zero open inbound ports.**

> Run `chattering node ...` if `chattering` is on your `PATH`, or `node /path/to/chattering/chattering-node.js ...` directly from a checkout. Outside `localhost` / `127.0.0.1`, the CLI refuses plaintext `http://` / `ws://` unless you explicitly pass `--insecure-ws` (never use `--insecure-ws` on untrusted networks).

### Part A — Shared Team GPU / Build Server (`--mode server`)

On your GPU or build server (which can sit behind a private VPC or NAT with outbound HTTPS only):

```bash
chattering node pair https://chattering.yourcompany.com \
  --mode server \
  --name gpu-01 \
  --tags gpu,cuda,docker \
  --no-browser
```

The CLI prints an 8-character TV pairing code (valid for 10 minutes) and an approval URL (`#remote-node-pair=XXXX-XXXX`).

1. As a **Hub admin**, open **Settings → compute nodes** (or follow the printed URL).
2. Enter the code and click **Inspect code**. Review the advertised CPUs, RAM, GPUs, and detected harnesses.
3. Under **Ownership scope**, select **Team — shared compute node (admin-managed)**.
4. To restrict access to a specific SSO-synced team group (for example `ml-eng`), uncheck **Allow everyone on team (non-guests)** and enter `ml-eng` in **Or restrict to groups (comma-separated)**.
5. Click **Approve & Enroll**.

The CLI receives its one-time `chn_<64-hex>` bearer token, saves it to `~/.config/chattering/remote-node.json` (`0600`), and exits cleanly. Start the persistent daemon (or wrap it in a systemd service):

```bash
chattering node run
```

Authorized members of `ml-eng` will now see **`● gpu-01`** in the composer's execution target picker (**`◎ Hub ▾`** → **`gpu-01`**). Removing a person from `ml-eng` in your IdP revokes access immediately on their next sign-in or live group update.

### Part B — Optional Employee Laptop Escape Hatch (`--mode laptop`)

If an engineer wants to run agents against a specific folder on their own laptop:

```bash
chattering node pair https://chattering.yourcompany.com \
  --mode laptop \
  --allow-dir ~/Projects/app \
  --max-access ask
```

1. Sign in to Chattering as **yourself**, open **Settings → compute nodes**, click **Inspect code**, confirm **Ownership scope** is **Personal — exclusively yours (invisible to admins & teammates)**, and click **Approve & Enroll**.
2. Start the laptop bridge:

```bash
chattering node run
```

Day-to-day local laptop controls (work over a local owner-only Unix socket / Windows named pipe, even if the Hub is unreachable):

```bash
chattering node status                      # Show config, connection & active runs
chattering node pause                       # Immediately block new remote runs (stays paired)
chattering node resume                      # Allow runs again
chattering node allow-dir ~/Projects/other  # Add another allowed folder (restart `run` to apply)
chattering node forget                      # Remove local credentials
```

*(Tip: If you already run Chattering's desktop hotkeys helper on your laptop, `node hotkeys-device.js ... --with-remote-hands` or `CHATTERING_LAPTOP_BRIDGE=1` can run both in one companion process.)*

> **Ironclad Laptop Privacy & Defense-in-Depth:**
> 1. **Zero admin visibility:** Personal laptop nodes are completely invisible to Hub administrators and teammates (`403 PERSONAL_NODE_FORBIDDEN` across list, inspect, pause, edit, revoke, and execute). Only `ownerUserId` can see or reach them.
> 2. **Fail-closed folder allowlist:** Starting `--mode laptop` without `--allow-dir` denies all path-bearing operations by default. Symlinks, broken symlinks, `..` traversal, and enclosing `.git` roots outside `--allow-dir` are blocked client-side on the laptop itself.
> 3. **Client-side access ceiling:** `--max-access look` (read-only) or `--max-access ask` (default; human approval required) is enforced on the laptop before reaching the local worker — even if the Hub is misconfigured or compromised.
> 4. **Clean lid-close handling:** Heartbeat pings (`20s`) and liveness timeout (`50s`) cleanly fail active runs instead of hanging when a laptop goes to sleep, and reconnect automatically with jittered backoff when it wakes.

---

## Step 6 — Connect Company Slack, GitHub, Email & Safe Team Automations

Open **Automations** in the left space bar (shortcut `Shift+Y`, URL hash `#systems`).

### Understand the Two-Lane Privacy Wall First

At the top of **Automations**, a lane bar separates two completely different storage and permission worlds:

| Lane Pill | Storage | Who Can See It | What Belongs Here |
|---|---|---|---|
| **`Personal · Private`** | Each person's own `~/notes/chattering/signals/signals.sqlite` (under their OS account) | **Strictly that person alone** — never enters team memory | Personal Gmail/IMAP, personal Slack DMs, Android/Desktop notifications, personal meetings |
| **`Team · Shared`** | Hub-owned `DATA_DIR/team-signals/signals.sqlite` (`0600`) | Authenticated team members filtered by **group** and **project** permissions (guests & walled accounts always denied) | Official company Slack channels, GitHub org repos, shared Google Workspace / M365 inbox, Linear, Jira |

**Hard privacy guarantees:** Personal signals never auto-enter the team store. The team Slack connector requests only `public_channel,private_channel` and hard-rejects DMs (`im`, `mpim`, or `D*` channel IDs, case-insensitive) on both polling and webhooks.

### Connect Official Company Sources

Switch to **`Team · Shared`** and open the **`Company Connectors`** subtab (admins configure connectors; non-admin members see a read-only summary with masked tokens):

1. **Slack App (`+ Slack App`):**
   - Create a Slack App in your workspace with Bot Token Scopes (`channels:read`, `groups:read`, `channels:history`, `groups:history`, `chat:write` if posting approvals/digests).
   - Enter **Bot OAuth Token (`xoxb-…`)**, **Signing Secret (Events API HMAC)**, optional **Channel IDs**, **Default Project**, **Allowed Groups** (blank = all company members), and optional **Channel / Repo → Project Map** lines (e.g. `#customer-bugs=web-app`).
   - Click **Test Connection**, then **Save (AES-256-GCM Vault)**.
   - On the saved Slack card, click **Copy** next to its signed webhook URL (`https://chattering.yourcompany.com/api/webhooks/slack/<connectorId>`), paste it into Slack **Event Subscriptions → Request URL**, and subscribe to channel message events (`message.channels`, `message.groups`, `app_mention`). Chattering verifies `X-Slack-Signature` (`v0=` HMAC-SHA256) and `X-Slack-Request-Timestamp` (±5 min replay guard) on raw bytes before answering `url_verification`.
   - **Important first step:** Click **Sync Now** once on the Slack connector card right after saving! Slack Events API payloads carry channel IDs (`C01234567`) instead of `#channel-name`; that first sync populates `cursor.channelNames` so your `#channel-name` project maps and automation filters match incoming webhooks immediately.

2. **GitHub App / Org (`+ GitHub App / Org`):**
   - Enter your **GitHub App / Org Token**, a random **Webhook Secret (`X-Hub-Signature-256`)**, **Organization**, and **Repositories** (comma-separated `owner/repo`).
   - Click **Test Connection** → **Save (AES-256-GCM Vault)**.
   - Copy the card's webhook URL (`https://chattering.yourcompany.com/api/webhooks/github/<connectorId>`) into GitHub Org or Repo **Settings → Webhooks** (Content type: `application/json`, Secret: matching webhook secret; events: Issues, Issue comments, Pull requests, Workflow runs).

3. **Google Workspace (`+ Google Workspace`) & Microsoft 365 (`+ Microsoft 365`):**
   - Connects shared inboxes (`support@yourcompany.com`), shared calendars, and Drive via official OAuth2 / Microsoft Graph polling (deduplicated canonically by RFC `Message-ID` across sources). Click **Test Connection** → **Save (AES-256-GCM Vault)** → **Sync Now**.

4. **Linear (`+ Linear`) & Jira (`+ Jira`):**
   - **Linear:** Enter **Linear API Key** (`lin_api_…`), **Webhook Secret (`Linear-Signature`)**, and **Team Keys** (e.g. `ENG, SUP`). Copy `/api/webhooks/linear/<connectorId>` into Linear Settings → Webhooks.
   - **Jira:** Enter **Jira Base URL** (`https://company.atlassian.net`), **Jira Account Email**, and **Jira API Token** (polled via `/rest/api/3/search/jql`).

In the **`Team Feed`** subtab, signals from webhooks and polls are canonically deduplicated across sources (no churn from changing `updated_at` timestamps or webhook-vs-poll overlap). Admins can also click **Deduplicate** at any time to compact older duplicates, or expand any signal and click **Automate in Cloud Env →**.

### Create a Safe Team Automation

Open the **`Team Automations`** subtab and click **+ New Team Automation**:

1. Enter **Name** (e.g. `Triage #customer-bugs`), choose **Project**, and write clear **Instructions**.
2. Set deterministic triggers: **Trigger Sources** (e.g. `slack, github`), **Channels / Repos Filter** (e.g. `#customer-bugs, acme/api`), and optional **Contains Keywords** (e.g. `CI failed, crash`).
3. Leave **Execution Environment** on **Standardized Cloud Project Env (Recommended)** (never runs on an engineer's sleeping laptop; host shell `check` triggers are forbidden on team automations).
4. Set **Access Mode** to **Human Approval (ask)** (or **Read-only (look)** for pure summaries).
   - **Prompt-injection defense:** Every external signal is wrapped in `<untrusted_signal>` fences (with embedded fence-breakout tags neutralized). Even if an automation is set to **Full**, any external trigger is **automatically clamped to `ask`** unless a Hub admin expands **Admin Override (External Full Access)**, checks **Allow unchecked full access on external signals (audited)**, and records a justification (minimum 8 characters) — which is written permanently to the audit log and auto-revoked if a non-admin later edits the prompt or triggers.
5. Set **Slack Approval / Digest Channel** (e.g. `#eng-alerts`), **Slack Connector**, and **Approver Groups** (e.g. `oncall, engineering`).
6. Click **Save & Enable** (or **Save Paused**).

When a clamped automation wants to take a write action (or emits `APPROVAL_NEEDED: <action>`), Chattering posts a Slack notification linking straight to **Automations → Team · Shared → Team Automations**, where an authenticated approver clicks **Approve** or **Deny** (and Chattering threads the decision back onto the original Slack message).

---

## Step 7 — Voice, Meetings & Semantic Search (Day-1 Cloud → Day-30 Own GPU)

Chattering's four auxiliary AI services — **Speech-to-Text**, **Speaker Diarization**, **Text-to-Speech (Read Aloud)**, and **Semantic Search** — run with **zero GPUs on Day 1** using standard cloud APIs, and cut over cleanly to your own NVIDIA GPU box on Day 30 with one command.

### Day 1 — Zero GPUs (Cloud APIs)

Open **Settings → AI services**. Each of the four cards has mode tabs (**`Off`**, **`Cloud API`** — labeled **`Provider-Native`** on Speaker Diarization — and **`Self-Hosted GPU`**):

| Card | Day-1 Cloud Options | Notes |
|---|---|---|
| **Speech-to-Text** | `OpenAI Audio` (`gpt-4o-mini-transcribe`), `Deepgram` (`nova-3`), `OpenAI-Compatible Endpoint` (Groq, faster-whisper-server) | Uses saved encrypted key or `OPENAI_API_KEY` / `DEEPGRAM_API_KEY` env var |
| **Speaker Diarization** | `Off (Dual-Track Me / Remote)` or `Provider-Native Diarization` | Dual-track already separates your mic (`Me`) from call audio (`Remote`); `Provider-Native` reuses Deepgram / OpenAI speaker labels with zero duplicate transcription |
| **Text-to-Speech (Read Aloud)** | `OpenAI Speech` (`gpt-4o-mini-tts`), `ElevenLabs` (`eleven_flash_v2_5`), `OpenAI-Compatible Endpoint` | Uses saved encrypted key or `OPENAI_API_KEY` / `ELEVENLABS_API_KEY` |
| **Semantic Search** | `OpenAI Embeddings + Local Vectors` (`text-embedding-3-small`), `OpenAI-Compatible Embeddings` (Voyage, Jina, OpenRouter, Ollama) | Stores L2-normalized Float32 vectors in local SQLite (`CACHE_DIR/semantic-vectors.db`) hybrid-boosted with FTS5 |

On each card: pick **`Cloud API`**, select the provider, paste your API key (or rely on your `.env` key), click **Test** to verify connectivity and latency live, then click **Save**. Turning any card **`Off`** hides its UI buttons cleanly without errors.

### Day 30 — Cut Over to Your Own NVIDIA GPU Box

All four self-hosted GPU services (`parakeet-stt` on `:8078`, `speaker-diarization` on `:8079`, `kokoro-tts` on `:8880`, `colbert-semantic` on `:8090`) total **~3.1 GB resident / ~5.6 GB peak VRAM** — fitting comfortably on a single 8–12 GB NVIDIA GPU (RTX 3060/4060/4070 or L4).

On your Linux GPU server (with NVIDIA drivers + NVIDIA Container Toolkit installed):

```bash
cd chattering/deploy/gpu-services
cp .env.example .env
# Edit .env: set BIND_HOST to your private Tailscale / WireGuard / VPC IP (e.g. 100.x.y.z)
# Never bind unauthenticated GPU services to 0.0.0.0 on the public internet!

docker compose --profile all up -d --build

# Probe health & latency, then switch your Hub from Cloud APIs to your GPU box in one shot:
node register-hub.js --host 100.x.y.z --check-only
node register-hub.js \
  --host 100.x.y.z \
  --hub https://chattering.yourcompany.com \
  --token "$CHATTERING_TOKEN"
```

You can also run selective profiles (e.g. `docker compose --profile speech --profile speaker up -d --build`) or split services onto GPU `1` via `GPU_SPEECH_ID=1`, `GPU_SPEAKER_ID=1`, `GPU_TTS_ID=1`, `GPU_SEMANTIC_ID=1` in `.env`. Switching **Semantic Search** to `local-colbert` automatically resets the sync ledger and re-indexes conversations, notes, and meetings into ColBERT.

### Cross-Platform Bot-Free Meeting Capture

Teammates record calls locally with zero meeting bots joining Zoom, Meet, Teams, or Slack:
- **Linux (`pipewire`):** Native dual-track capture via `pw-cat` (microphone + sink monitor) and automatic call detection.
- **macOS (`macos-coreaudio`):** Uses a macOS 14.2+ CoreAudio Process Tap / ScreenCaptureKit helper (`audiotee` or `CHATTERING_MACOS_AUDIO_HELPER`, requiring **Screen & System Audio Recording** permission) or `ffmpeg` + `brew install blackhole-2ch` with a Multi-Output Device; degrades cleanly to mic-only if no loopback is configured.
- **Windows (`windows-wasapi`):** Uses `chattering-wasapi-audio.exe` (`CHATTERING_WIN_AUDIO_HELPER`) or `ffmpeg` WASAPI loopback (`-f wasapi -loopback 1`) / DirectShow + Stereo Mix or VB-Audio Virtual Cable.

On any teammate's laptop, verify audio capture and Hub AI service readiness with one command:

```bash
chattering meetings doctor
# (or from a desktop hotkeys install: node hotkeys-device.js meeting doctor)
```

It prints exact, OS-specific remediation commands for any missing tool, loopback device, or permission.

---

## Step 8 — Day-2 Operations: Offboarding, Audit Logs, Backups & Upgrades

### 1. One-Click Instant Offboarding

Open **Settings → team** and find the person under **Team roster & instant offboarding**:

- To kick active sessions *without* disabling the account (e.g. lost laptop), click **Revoke sessions**.
- To offboard a departed teammate, click **Offboard…**, enter a **Reason (recorded in audit log)**, decide whether to check **Also permanently destroy their cloud project-env workspaces**, and click **Offboard member now**.

**What happens atomically on click:**
1. Account is marked `disabled: true`, all `session` and `invite` credentials are revoked, any open invites they created are revoked, and `users.json` is written to disk **first** so subsequent HTTP/WS requests fail immediately.
2. All live `/api/events` SSE streams, Yjs collaborative editor WebSockets (`4003`), and `/api/v2/ws` sockets are closed immediately.
3. All active Classic and v2 agent runs, delegations, goals, compute graphs, sandboxes, and live terminals are aborted, and their `account-host.js` process is forgotten.
4. All personal Remote Hands laptop bridges are disconnected and revoked (`4003 REVOKED`).
5. All live Company AI Gateway `cgw_...` grants are revoked immediately (and their WebSocket tunnels destroyed).
6. All paired hotkeys helpers, browser extensions, Anywhere phones, push subscriptions, and sync peers for that user are revoked.
7. Their Cloud Project Environment workspaces are transitioned to `sleeping` by default — stopping compute immediately while preserving uncommitted git worktrees so teammates can **Fork** their work. Checking the destroy checkbox deletes those workspaces permanently instead.
8. A permanent `user.offboarded` audit receipt (with `auditId` and per-subsystem counts) is recorded and displayed right above the roster.

> **Notes:** The owner account is protected (`Owner (protected)`) and admins cannot offboard themselves. Re-clicking **Sweep / Destroy…** on an already-disabled user is safe and idempotent. To also purge the departed user's encrypted personal tool credentials vault (`tool-creds.enc.json`), call `POST /api/team/offboard` with `{ "userId": "<id>", "purgeToolCredentials": true }`.

### 2. Search & Export the Team Audit Log

Scroll to **Team audit log** in **Settings → team** (`DATA_DIR/audit-log.jsonl`, mode `0600`, append-only):
- Every record is automatically deep-scrubbed of tokens (`cgw_`, `chn_`, `chk_`, `chwh_`, `sk-`, `ghp_`, `github_pat_`, `xox*`, `lin_api_`, `glpat-`, `AIza`, `AKIA`), PEM private keys, and URL credentials.
- Filter by free-text query (**actor, target, action, IP**), action prefix (`sso.`, `user.`, `team.`, `remote_node.`, `project_env.`, `ai_services.`, `auth.`, or type prefixes like `ai_gateway.` / `team_system.` in the search box), and outcome (**Success only** / **Failures only**), then click **Filter**.
- Click **Download JSON** or **Download CSV** (`/api/team/audit/export?format=json|csv`). CSV exports follow RFC-4180 and neutralize spreadsheet formula injection (`=`, `+`, `-`, `@`).

### 3. Automated Online SQLite Backups & Verified Restore

Never back up a live SQLite WAL database with raw `tar` or `cp`. Use `deploy/server/backup-restore.sh`, which snapshots every `.db` / `.sqlite` database online (`sqlite3 .backup` or `node:sqlite VACUUM INTO`), verifies `PRAGMA integrity_check === "ok"`, writes `backup-manifest.json` + `SHA256SUMS`, excludes rebuildable `cache/` and `runtime/`, rejects Tar-Slip/symlink attacks on verify/restore, and updates `DATA_DIR/last-backup.json` (shown in **Settings → team**).

**Create and verify an online backup (while the Hub stays live):**

```bash
# Dry-run preview
sudo bash /opt/chattering/deploy/server/backup-restore.sh backup \
  --hub-dir /var/lib/chattering \
  --out /var/backups/chattering \
  --dry-run

# Take verified backup, keeping newest 14 archives
sudo bash /opt/chattering/deploy/server/backup-restore.sh backup \
  --hub-dir /var/lib/chattering \
  --out /var/backups/chattering \
  --keep 14

# Independently verify any archive (checksums + SQLite integrity_check)
sudo bash /opt/chattering/deploy/server/backup-restore.sh verify \
  /var/backups/chattering/chattering-backup-<timestamp>.tar.gz
```

*(For Docker Compose, run `backup-restore.sh` against the host bind mount or inside the container against `/var/lib/chattering` mounted to a backup volume.)*

**Restore cleanly (preserves previous state in `.pre-restore-<timestamp>`):**

```bash
sudo systemctl stop chattering

# Preview restore first
sudo bash /opt/chattering/deploy/server/backup-restore.sh restore \
  /var/backups/chattering/chattering-backup-<timestamp>.tar.gz \
  --hub-dir /var/lib/chattering \
  --dry-run

# Restore and fix ownership
sudo bash /opt/chattering/deploy/server/backup-restore.sh restore \
  /var/backups/chattering/chattering-backup-<timestamp>.tar.gz \
  --hub-dir /var/lib/chattering \
  --force

sudo chown -R chattering:chattering /var/lib/chattering/{config,data,notes}
sudo systemctl start chattering
curl -fsS http://127.0.0.1:7433/health && curl -fsS http://127.0.0.1:7433/ready
```

### 4. Zero-Drop Drained Upgrades (`deploy/server/upgrade.sh`)

`deploy/server/upgrade.sh` automates a disciplined, reversible 5-step upgrade:
1. Pre-flight probe on `/health` and `/ready`.
2. Verified online pre-upgrade backup via `backup-restore.sh` (`backup` + `verify`).
3. Drains active work by polling `GET /ready` until `activeRuns == 0` (up to `--wait-idle` seconds, default `120`; refuses to interrupt live runs unless `--force` is passed).
4. Applies the update (`git pull --ff-only` + `npm ci --prefix runtime --omit=dev` + `systemctl restart chattering` on systemd; or `git pull --ff-only` + `docker compose build chattering` + `up -d chattering` on Docker).
5. Verifies `/health` (`200`), `/ready` (`200`, `ready: true`), and `scripts/hub-status.js`. If any post-upgrade check fails, it prints exact copy-pasteable rollback commands pointing to the pre-upgrade commit and verified backup archive.

```bash
# Always preview first
bash /opt/chattering/deploy/server/upgrade.sh \
  --dry-run \
  --hub-dir /var/lib/chattering \
  --url http://127.0.0.1:7433

# Bare-metal / VM systemd upgrade (wait up to 5 minutes for active agent runs to finish)
sudo bash /opt/chattering/deploy/server/upgrade.sh \
  --mode systemd \
  --app-dir /opt/chattering \
  --hub-dir /var/lib/chattering \
  --wait-idle 300

# Docker Compose upgrade
bash deploy/server/upgrade.sh \
  --mode docker \
  --compose-dir deploy/server \
  --hub-dir /var/lib/chattering \
  --wait-idle 300
```

---

## Security Prerequisites & Honest Trade-Offs

Before onboarding your full team onto a production Hub, review this checklist (drawn directly from Chattering's adversarial security audit in [`design/127`](../design/127-startup-security-audit.md) and load-testing report in [`design/128`](../design/128-startup-hardening-and-readiness.md)):

### Mandatory Production Prerequisites

- **HTTPS/WSS & Host allowlisting:** Always terminate TLS at Caddy or your reverse proxy, set `CHATTERING_PUBLIC_URL=https://<fqdn>` and `CHATTERING_ALLOWED_HOSTS=<fqdn>`, configure OIDC `allowedDomains` + `backchannelLogout: true`, and never run Remote Hands with `--insecure-ws` over untrusted networks.
- **External vault master keys + off-host encrypted backups:** Supply all four 64-hex vault master keys (`CHATTERING_ENV_VAULT_KEY`, `CHATTERING_SECRETS_KEY`, `CHATTERING_AI_GATEWAY_KEY`, `CHATTERING_CONNECTORS_KEY`) via `/etc/chattering/env`, Docker `.env`, systemd `LoadCredential=`, or KMS — and back those keys up **separately** from `HUB_DIR` tarballs. Encrypt backup archives (age/GPG/KMS) before shipping to S3/GCS/B2.
- **Cloud VM metadata protection (IMDS):** Chattering's outbound HTTP clients block `169.254.0.0/16`, `metadata.google.internal`, `fd00:ec2::254`, `100.100.100.200`, and `3xx` redirects, while intentionally permitting private RFC 1918 / Tailscale addresses for self-hosted GPUs and internal IdPs. Restrict `admin`/`owner` roles to trusted infrastructure operators, and enforce **IMDSv2 (hop limit = 1)** or host egress blocking to `169.254.169.254` for the `chattering` service user.
- **Edge rate limiting:** Chattering includes bounded in-memory sliding-window rate limiters on unauthenticated `BEFORE_SIGN_IN` endpoints (`/api/v2/remote-hands/pair*`, `/api/webhooks/*`, `/auth/sso/backchannel-logout`), which reset on process restart. On internet-facing Hubs, add reverse-proxy or Cloudflare rate limiting in front.
- **Container kernel trust boundary:** Cloud Project Environments harden containers (`--cap-drop=ALL`, `no-new-privileges:true`, non-root UID, CPU/RAM/PID limits), but containers share the host kernel and `Dockerfile`/`setupCommands` run repository-defined commands. Prefer **rootless Podman** or a dedicated compute VM over rootful Docker on shared hubs, and treat untrusted third-party repositories with care.

### Honest Architectural Trade-Offs

- **Single-Hub scale sweet spot (3–50 people):** Chattering is engineered as a fast, zero-external-database Node.js + SQLite WAL Hub. Under our 25-concurrent-user mixed load test (25 live SSE streams, 926 HTTP requests, concurrent AI Gateway spend writes, signed Slack webhook bursts, encrypted Tool Vault writes, and real v2 turns), it ran with **0% errors, zero `SQLITE_BUSY`, ~89–110 ms p95 HTTP latency, ~230–315 MB RSS, and a 546 ms graceful drain**. Teams beyond ~50 concurrent heavy users should run separate Hubs per division rather than trying to cluster SQLite.
- **Single-request LLM overshoot backstop:** Synchronous in-flight reservations and near-limit serialization eliminate parallel burst overspend, but an LLM provider only reports final token counts after a single already-accepted request finishes streaming. Always set hard monthly billing limits at Anthropic / OpenAI / Google as a secondary financial backstop.
- **Loopback-only AI Gateway & Remote Hands:** The Company AI Gateway listens on `127.0.0.1` on the Hub, so local and Cloud Project Env runs route through it directly, while `remote-node` runs skip injecting an unreachable loopback URL (and still never receive raw Hub keys).
- **Cold adapter discovery & short metadata caches:** The very first agent turn after a Hub restart pays ~6–8s for CLI catalog discovery (coalesced single-flight so parallel users never trigger a storm; subsequent turns are cached). Status routes (`/api/team/backup-info`, `/api/team/setup-status`, `/api/project-envs`) cache metadata for 10–30s; click **Refresh** / **Refresh checks** (or append `?refresh=1`) when inspecting immediately after a disk change.
- **AI services cloud vs. self-hosted trade-offs:** Cloud `provider-native` diarization separates speakers within a single call, but cross-meeting voice recognition ("Sarah from last Tuesday's call") requires self-hosted `local-speaker` (TitaNet-large 192-d embeddings). Cloud REST STT (`openai`) transcribes cleanly on stop rather than streaming live interim captions (use `local-parakeet` for live WebSocket dictation previews).

---

## Appendix — Try the Whole Stack Locally in 5 Minutes

Want to click through every single Startup & Teams screen, pair a local Remote Hands node, inspect the Company AI Gateway, and test online backups **right now** without touching your real Chattering installation?

This command boots a 100% isolated sandbox Hub on port `7488` with its own state directory, empty `HOME`, disabled sync/watchers, and its own install-specific browser cookie (so it will not sign you out of a local Chattering running on `7433`):

```bash
# Once per fresh git checkout (requires Node.js >= 22.19):
npm ci --prefix runtime --omit=dev --no-audit --no-fund

SANDBOX=/tmp/chattering-startup-sandbox
rm -rf "$SANDBOX"
mkdir -p "$SANDBOX/home" "$SANDBOX/hub" "$SANDBOX/backups"

# Boot the isolated Team Hub in the foreground (Ctrl+C triggers clean graceful drain)
env -u XDG_CONFIG_HOME -u XDG_DATA_HOME -u XDG_CACHE_HOME \
    -u CHATTERING_DELEGATION -u CHATTERING_CONV_ID -u CHATTERING_NODE_ID -u CHATTERING_SESSION \
  HOME="$SANDBOX/home" \
  CHATTERING_HUB_DIR="$SANDBOX/hub" \
  CHATTERING_UNPRIVILEGED_HUB=0 \
  CHATTERING_HOST=127.0.0.1 \
  PORT=7488 \
  CHATTERING_TLS_PORT=0 \
  CHATTERING_PREVIEW_PORT=0 \
  CHATTERING_PREVIEW_TLS_PORT=0 \
  CHATTERING_NO_SYNC=1 \
  CHATTERING_NO_WATCH=1 \
  CHATTERING_DISABLE_DELEGATION_CALLBACKS=1 \
  CHATTERING_DRAIN_GRACE_MS=350 \
  node server.js
```

In a second terminal, verify health and open the sandbox already signed in as the Hub owner:

```bash
SANDBOX=/tmp/chattering-startup-sandbox
curl -fsS http://127.0.0.1:7488/health && echo ""
curl -fsS http://127.0.0.1:7488/ready && echo ""
TOKEN="$(cat "$SANDBOX/hub/cache/lan-token")"
echo "Open in browser: http://127.0.0.1:7488/?token=$TOKEN"
```

### 5-Minute Live Rehearsal Checklist

1. **Settings → team:** Review the 6-item **Deployment & readiness checklist**, inspect the **Team setup wizard** (`OIDC Redirect URI`, `Test SSO Discovery`, provisioning modes), and view the **Team audit log** (`Download JSON` / `Download CSV`).
2. **Settings → company AI gateway:** Add a test provider (or real key), click **Test connection**, configure **Billing mode & multi-dimensional budgets** (`hybrid` or `company-pool`) and **Mid-run circuit breakers**.
3. **Settings → my tool credentials:** Save your **Git author identity** and a personal work token; verify only the masked hint is displayed.
4. **Settings → AI services:** Toggle **Speech-to-Text**, **Speaker Diarization**, **Text-to-Speech (Read Aloud)**, and **Semantic Search** between **Off**, **Cloud API**, and **Self-Hosted GPU**.
5. **Settings → compute nodes:** Pair a local laptop bridge against the sandbox in a third terminal (loopback `http://127.0.0.1:7488` needs no `--insecure-ws`):
   ```bash
   node chattering-node.js pair http://127.0.0.1:7488 \
     --mode laptop \
     --name sandbox-laptop \
     --allow-dir /tmp \
     --max-access ask \
     --config "$SANDBOX/remote-node.json" \
     --no-browser
   ```
   Approve the code in **Settings → compute nodes**, then run:
   ```bash
   node chattering-node.js run \
     --config "$SANDBOX/remote-node.json" \
     --socket "$SANDBOX/remote-node.sock"
   ```
   Test `node chattering-node.js pause --socket "$SANDBOX/remote-node.sock"` and watch the badge flip to **`❚❚ Paused`** live in the browser!
6. **Automations (`Shift+Y`, `#systems`):** Flip between **`Personal · Private`** and **`Team · Shared`**, inspect **`Company Connectors`** (Slack, GitHub, Google Workspace, Microsoft 365, Linear, Jira) and **`Team Automations`** (`Standardized Cloud Project Env (Recommended)` + `External → Ask` badge).
7. **Backup & Upgrade Dry-Run:**
   ```bash
   bash deploy/server/backup-restore.sh backup --hub-dir "$SANDBOX/hub" --out "$SANDBOX/backups"
   bash deploy/server/backup-restore.sh verify "$SANDBOX/backups"/chattering-backup-*.tar.gz
   bash deploy/server/upgrade.sh --dry-run --hub-dir "$SANDBOX/hub" --url http://127.0.0.1:7488
   ```
   Refresh **Settings → team** (`Refresh checks`) and watch **Backups & SQLite WAL health** turn green (`Ready`)!
8. **Clean teardown:** Stop the sandbox server (`Ctrl+C` — observe clean graceful drain) and delete the temp directory:
   ```bash
   rm -rf /tmp/chattering-startup-sandbox
   ```
