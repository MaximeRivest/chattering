# Deploying Chattering Team Hub (15-Minute Operator Runbook)

Deploy a self-hosted, HTTPS-protected Chattering Team Hub on any Ubuntu/Debian cloud VM (AWS EC2, GCP Compute Engine, Hetzner Cloud) or bare-metal Linux server in ~15 minutes.

## Choose Your Deployment Topology

| Topology | Setup Time | Isolation Model | Best For |
|---|---:|---|---|
| **Option A: Docker Compose + Caddy** (`docker-compose.yml`) | ~5 min | Non-root container user (`chattering` UID 990) + `isolation: per-person` / Mission 4 cloud project-envs / Mission 5 Remote Hands | Fastest cloud startup deployment, zero host package management |
| **Option B: Bare-Metal / VM systemd** (`install-server.sh`) | ~10 min | Full **Unprivileged Hub** (`CHATTERING_UNPRIVILEGED_HUB=1`, `design/120`): dedicated `chattering` system user, root-owned `chattering-as`, per-person Linux OS accounts (`%chattering-people`) | Strict OS-level multi-tenant filesystem isolation, Nix/Linux engineering teams |
| **Option C: One-Paste Cloud-Init** (`cloud-init.yaml`) | ~5 min hands-off | Same as Option B + UFW firewall + automated daily verified backups | Fresh AWS / GCP / Hetzner VM provisioning |

---

## Option A: Docker Compose + Caddy Automatic HTTPS (Fastest)

### Prerequisites
- Linux VM with Docker Engine + Docker Compose v2
- DNS `A`/`AAAA` record pointing `chattering.yourcompany.com` to the VM's public IP
- Ports `80/tcp`, `443/tcp`, and `443/udp` open in your firewall / security group (keep `7433` private!)

### 1. Configure Environment
```bash
git clone https://github.com/MaximeRivest/chattering.git
cd chattering/deploy/server
cp .env.example .env
chmod 0600 .env
```

Edit `.env`:
- Set `CHATTERING_DOMAIN=chattering.yourcompany.com`
- Set `CADDY_EMAIL=ops@yourcompany.com`
- Set `CHATTERING_PUBLIC_URL=https://chattering.yourcompany.com`
- Set `CHATTERING_ALLOWED_HOSTS=chattering.yourcompany.com`
- Generate master vault keys:
  ```bash
  openssl rand -hex 32   # -> CHATTERING_ENV_VAULT_KEY
  openssl rand -hex 32   # -> CHATTERING_SECRETS_KEY
  ```
- Optionally add Day-1 cloud API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `DEEPGRAM_API_KEY`, `ELEVENLABS_API_KEY`).

### 2. Start the Hub + Caddy
```bash
docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:7433/health
```

### 3. Get the Bootstrap Owner Token & Complete Setup Wizard
```bash
docker compose exec chattering cat /var/lib/chattering/cache/lan-token
```
1. Open `https://chattering.yourcompany.com` and sign in with the token above.
2. Open **Settings → Team** and walk through the **Team Setup Wizard**:
   - Confirm Public HTTPS URL and copy the **OIDC Redirect URI** (`https://chattering.yourcompany.com/auth/sso/callback`) into Google Workspace / Okta / Microsoft Entra ID / Keycloak / Authentik.
   - Enter OIDC Issuer, Client ID, Client Secret, Allowed Domains, and Admin Groups.
   - Click **Test SSO Discovery** to verify `.well-known/openid-configuration` + JWKS live.
   - Choose `workspace-only` (default for cloud/Docker) and click **Save Team Configuration**.

---

## Option B: Bare-Metal / VM systemd (`install-server.sh`, Unprivileged Hub)

For strict per-person Linux OS account walls (`design/120`):

```bash
git clone https://github.com/MaximeRivest/chattering.git /opt/chattering
cd /opt/chattering
sudo bash deploy/server/install-server.sh \
  --app-dir /opt/chattering \
  --hub-dir /var/lib/chattering \
  --domain chattering.yourcompany.com \
  --email ops@yourcompany.com \
  --with-caddy
```

What `install-server.sh` configures idempotently:
- Dedicated system account `chattering` (UID `< 1000`, `/usr/sbin/nologin`, NOT in `chattering-people` or `sudo`)
- `/var/lib/chattering/{config,data,cache,notes,people,runtime}` with `0700`/`0755` permissions and default POSIX ACLs
- Root-owned `/usr/local/bin/chattering-as` (`0755`) and `visudo`-validated `/etc/sudoers.d/chattering`
- `/etc/chattering/env` (`0640 root:chattering`) with generated 32-byte hex vault/secrets keys
- Hardened `/etc/systemd/system/chattering.service` (`CHATTERING_UNPRIVILEGED_HUB=1`)
- Caddy reverse proxy with unbuffered SSE (`flush_interval -1`) and WebSocket support
- Readiness report via `node scripts/hub-status.js`

To add a human Linux user for per-person OS isolation:
```bash
sudo useradd -m -G chattering-people alice
sudo install -d -o alice -g alice -m 0750 /var/lib/chattering/people/alice/sessions
sudo setfacl -m u:chattering:rX /var/lib/chattering/people/alice /var/lib/chattering/people/alice/sessions
```
Then link `alice` in **Settings → People** (or configure `sso.provisioningMode = "os-account-helper"`).

---

## Option C: Cloud-Init (AWS / GCP / Hetzner)

1. Edit `deploy/server/cloud-init.yaml` and replace `chattering.example.com` and `ops@example.com`.
2. Paste into AWS EC2 User Data, GCP `user-data` metadata, or Hetzner Cloud-Init when creating an Ubuntu 24.04 VM.
3. Wait ~3–5 minutes for bootstrap to complete, then inspect:
   ```bash
   sudo systemctl status chattering caddy chattering-backup.timer
   sudo cat /var/lib/chattering/cache/lan-token
   ```

---

## Connecting Optional GPU Services (`deploy/gpu-services/`)

Chattering runs on Day 1 with zero GPUs using cloud APIs (`OPENAI_API_KEY`, `DEEPGRAM_API_KEY`, `ELEVENLABS_API_KEY`). When you add a GPU box on Day 30:
1. Follow `deploy/gpu-services/README.md` on your GPU machine.
2. Register the GPU endpoints via `node deploy/gpu-services/register-hub.js --host <gpu-tailscale-ip> --hub https://chattering.yourcompany.com --token "$CHATTERING_TOKEN"`, or enter URLs in **Settings → AI services**.

---

## Backups, Verification & Restore

`backup-restore.sh` performs **online-consistent SQLite snapshots** (`sqlite3 .backup` / `node:sqlite VACUUM INTO`) of all hub databases, runs `PRAGMA integrity_check`, writes SHA-256 checksums, excludes rebuildable `cache/` & `runtime/`, and records status in `DATA_DIR/last-backup.json` (visible in **Settings → Team**).

### Take a Consistent Online Backup
```bash
# Dry-run first
sudo bash /opt/chattering/deploy/server/backup-restore.sh backup \
  --hub-dir /var/lib/chattering \
  --out /var/backups/chattering \
  --dry-run

# Create verified backup (retaining newest 14 archives)
sudo bash /opt/chattering/deploy/server/backup-restore.sh backup \
  --hub-dir /var/lib/chattering \
  --out /var/backups/chattering \
  --keep 14
```

### Verify an Archive
```bash
sudo bash /opt/chattering/deploy/server/backup-restore.sh verify \
  /var/backups/chattering/chattering-backup-20261230T031500Z.tar.gz
```

### Restore & Rollback
```bash
# 1. Stop Chattering so no active writer competes with restored SQLite files
sudo systemctl stop chattering

# 2. Preview restore
sudo bash /opt/chattering/deploy/server/backup-restore.sh restore \
  /var/backups/chattering/chattering-backup-20261230T031500Z.tar.gz \
  --hub-dir /var/lib/chattering \
  --dry-run

# 3. Restore (automatically preserves existing state in /var/lib/chattering/.pre-restore-<ts>)
sudo bash /opt/chattering/deploy/server/backup-restore.sh restore \
  /var/backups/chattering/chattering-backup-20261230T031500Z.tar.gz \
  --hub-dir /var/lib/chattering \
  --force

# 4. Ensure ownership & restart
sudo chown -R chattering:chattering /var/lib/chattering/{config,data,notes}
sudo systemctl start chattering
curl -fsS http://127.0.0.1:7433/health
```

> **Reminder:** Keep `/etc/chattering/env` (or your `.env` containing `CHATTERING_ENV_VAULT_KEY`, `CHATTERING_SECRETS_KEY`, `CHATTERING_AI_GATEWAY_KEY`, and `CHATTERING_CONNECTORS_KEY`) backed up in your team password manager / KMS! If those keys live only in env vars, you need them to decrypt your vault files after restoring onto a brand-new host.

---

## Upgrades & Rollback

### Recommended: Drained Upgrade (`upgrade.sh`)
```bash
# Preview the upgrade plan without making changes:
sudo bash /opt/chattering/deploy/server/upgrade.sh --dry-run

# Run a verified pre-upgrade backup, wait for active runs to drain, update, and verify /health + /ready:
sudo bash /opt/chattering/deploy/server/upgrade.sh \
  --app-dir /opt/chattering --hub-dir /var/lib/chattering --wait-idle 300
```

### Manual Bare-Metal / systemd Upgrade
```bash
# 1. Take a pre-upgrade backup
sudo bash /opt/chattering/deploy/server/backup-restore.sh backup \
  --hub-dir /var/lib/chattering --out /var/backups/chattering

# 2. Record current commit for rollback, pull & update locked runtime
cd /opt/chattering
git rev-parse HEAD > /tmp/chattering-prev-commit
sudo git pull --ff-only
sudo npm ci --prefix runtime --omit=dev --no-audit --no-fund
sudo install -o root -g root -m 0755 install/chattering-as /usr/local/bin/chattering-as
sudo systemctl restart chattering
curl -fsS http://127.0.0.1:7433/health
```

### Rollback
```bash
cd /opt/chattering
sudo git checkout "$(cat /tmp/chattering-prev-commit)"
sudo npm ci --prefix runtime --omit=dev --no-audit --no-fund
sudo systemctl restart chattering
```

### Docker Compose Upgrade
```bash
cd chattering/deploy/server
git pull --ff-only
docker compose up -d --build
```
