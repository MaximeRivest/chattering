# Deploying Hosted Chattering (`https://app.rockfrog.ai`)

Production deployment stack for **Hosted `app.rockfrog.ai` Mode** (`CHATTERING_HOSTED_APP=1`, see [`design/134-hosted-rockfrog-app.md`](../../design/134-hosted-rockfrog-app.md)).

Anyone can sign up in one click with **Google** or **GitHub**, connect **their own** OpenAI/Codex, Anthropic/Claude, Antigravity (AGY), or Meta Muse subscription inside a strictly isolated per-user directory (`DATA_DIR/hosted-users/<userId>/`), and seamlessly bridge out to their **phone**, their **laptop** (Remote Hands Desktop Companion), a **Company Hub**, or **self-hosting** with zero lock-in.

## Files in This Directory

| File | Purpose |
| --- | --- |
| [`Caddyfile`](./Caddyfile) | Automatic Let's Encrypt HTTPS, unbuffered SSE/WebSocket proxying, strict security headers, and separate sandboxed artifact preview origin |
| [`chattering-hosted.service`](./chattering-hosted.service) | Hardened systemd unit (`UMask=0077`, `ProtectSystem=strict`, `NoNewPrivileges=yes`) running Chattering on loopback behind Caddy |
| [`.env.example`](./.env.example) | Environment template for OAuth client credentials, soft-launch allowlists, and vault master keys (zero hardcoded secrets) |

## Prerequisites

- Linux server (Ubuntu 24.04 / Debian 12 / NixOS) with Node.js `>= 22.19` (`.node-version` pins `24.18.0`) and Caddy `>= 2.7`.
- DNS `A`/`AAAA` records pointing to the server:
  - `app.rockfrog.ai` (main workspace)
  - `preview.rockfrog.ai` (sandboxed HTML artifact preview origin)
- Installed agent CLIs on the host `PATH` for whichever native subscription login flows you want users to run (`pi` is bundled in `runtime/`; install `claude`, `codex`, `agy`, `muse` if exposing native CLI sign-ins).

## Step 1 — Create OAuth Apps

### Google (OIDC with PKCE `S256`)

1. Open Google Cloud Console → **APIs & Services → Credentials → Create Credentials → OAuth client ID** (Application type: **Web application**).
2. Add Authorized JavaScript origin: `https://app.rockfrog.ai`
3. Add Authorized redirect URI:
   ```text
   https://app.rockfrog.ai/auth/google/callback
   ```
4. Record the Client ID and Client Secret as `CHATTERING_GOOGLE_CLIENT_ID` and `CHATTERING_GOOGLE_CLIENT_SECRET`.

### GitHub (OAuth2)

1. Open GitHub → **Settings → Developer settings → OAuth Apps → New OAuth App**.
2. Set Homepage URL: `https://app.rockfrog.ai`
3. Set Authorization callback URL:
   ```text
   https://app.rockfrog.ai/auth/github/callback
   ```
4. Record the Client ID and Client Secret as `CHATTERING_GITHUB_CLIENT_ID` and `CHATTERING_GITHUB_CLIENT_SECRET`.

## Step 2 — Install Chattering & Runtime

```bash
sudo useradd --system --home-dir /var/lib/chattering --shell /usr/sbin/nologin chattering
sudo mkdir -p /opt/chattering /etc/chattering /var/lib/chattering/{config,data,cache,notes}
sudo chown -R chattering:chattering /var/lib/chattering
sudo chmod 0700 /var/lib/chattering

# Clone or unpack release into /opt/chattering and install locked runtime deps
sudo git clone https://github.com/MaximeRivest/chattering.git /opt/chattering
cd /opt/chattering
sudo npm ci --prefix runtime --omit=dev --no-audit --no-fund
```

## Step 3 — Configure Environment Secrets

```bash
sudo cp /opt/chattering/deploy/hosted-app/.env.example /etc/chattering/hosted-app.env
sudo chown root:chattering /etc/chattering/hosted-app.env
sudo chmod 0640 /etc/chattering/hosted-app.env
sudo $EDITOR /etc/chattering/hosted-app.env
```

Fill in:
- `CHATTERING_GOOGLE_CLIENT_ID` / `CHATTERING_GOOGLE_CLIENT_SECRET`
- `CHATTERING_GITHUB_CLIENT_ID` / `CHATTERING_GITHUB_CLIENT_SECRET`
- Four 32-byte hex vault keys generated via `openssl rand -hex 32`
- Optionally `CHATTERING_HOSTED_INVITE_ONLY=1` and/or `CHATTERING_HOSTED_ALLOWED_EMAILS=alice@example.com,@rockfrog.ai` for a controlled soft launch.

## Step 4 — Start systemd Service & Caddy

```bash
sudo cp /opt/chattering/deploy/hosted-app/chattering-hosted.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now chattering-hosted.service

# Verify local readiness
curl -fsS http://127.0.0.1:7433/health
```

Install the Caddyfile and reload Caddy:

```bash
sudo cp /opt/chattering/deploy/hosted-app/Caddyfile /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

Ensure Caddy receives `CHATTERING_DOMAIN`, `CHATTERING_PREVIEW_DOMAIN`, and `CADDY_EMAIL` (either via a systemd drop-in `EnvironmentFile=/etc/chattering/hosted-app.env` on `caddy.service` or by substituting the literals in `/etc/caddy/Caddyfile`).

## Step 5 — Smoke Check

1. Visit `https://app.rockfrog.ai` — unauthenticated browser requests redirect cleanly to `https://app.rockfrog.ai/login`, displaying **"Continue with Google"** and **"Continue with GitHub"**.
2. Sign in with a test account and confirm:
   - Your user record is provisioned with `role: "member"` (never `owner`).
   - Your isolated home exists at `/var/lib/chattering/data/hosted-users/<userId>/` with mode `0700`.
   - Connecting an AI API key or native subscription updates your card to **Connected ✓** without affecting other users.
   - Phone QR, **"Connect my laptop"** (`Settings → compute nodes`), **"Add a Company Hub"**, and **"Export my workspace"** all work cleanly.

## Security & Scaling Notes

- **Per-user credential & workspace isolation:** Every hosted user gets dedicated `0700` `home/` and `workspace/` directories and a dedicated `v2/hands/worker.js` spawned with `hostedUserEnv(userId)` (which strips Hub AI/control-plane env vars and isolates `HOME`, `XDG_*`, `PI_CODING_AGENT_DIR`, `CLAUDE_CONFIG_DIR`, and `CODEX_HOME`).
- **Process boundary trade-off (see [`design/134-hosted-rockfrog-app.md`](../../design/134-hosted-rockfrog-app.md)):** In this single-UID systemd deployment, isolation is enforced by environment/path boundaries + API authorization. Because agents can execute arbitrary shell commands, **before opening public self-signup to untrusted internet users**, combine Hosted App mode with per-user OS accounts (`design/106` / `design/120`), Bubblewrap/nsjail sandboxing, or per-user microVMs (Firecracker / Fly Machines), or gate early access using `CHATTERING_HOSTED_ALLOWED_EMAILS` / `CHATTERING_HOSTED_INVITE_ONLY=1`.
- **Backups:** Back up `/var/lib/chattering` and `/etc/chattering/hosted-app.env` (encrypted). Users can also self-export their own workspace and conversations at any time via `GET /api/hosted/export`.
