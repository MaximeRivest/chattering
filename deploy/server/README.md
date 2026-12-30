# Deploying Chattering Team Hub (15-Minute Operator Runbook)

Deploy a self-hosted, HTTPS-protected Chattering Team Hub on any Ubuntu/Debian cloud VM (AWS EC2, GCP Compute Engine, Hetzner Cloud) or bare-metal Linux server in ~15 minutes.

## Choose Your Deployment Topology

| Topology | Setup Time | Isolation & Compute Model | Best For |
|---|---:|---|---|
| **Option A: Docker Compose + Caddy** (`docker-compose.yml`) | ~5 min | Non-root container user (`chattering` UID 990, `cap_drop: ALL`, `no-new-privileges: true`) paired with **Remote Hands** (team GPU/devbox servers or laptops) and lightweight local git/Pi runs. Does **not** run nested Docker/Podman/`bwrap` Cloud Project Envs inside the Hub container. | Fastest cloud Hub ("Brain") launch with zero host package management when heavy builds/containers run on Remote Hands servers |
| **Option B: Bare-Metal / VM systemd** (`install-server.sh`) | ~10 min | Full **Unprivileged Hub** (`CHATTERING_UNPRIVILEGED_HUB=1`, `design/120`): dedicated `chattering` system user, root-owned `chattering-as`, per-person Linux OS accounts (`%chattering-people`), plus **rootless Podman** and Ubuntu 24.04 AppArmor-ready **`bwrap`** for local Cloud Project Envs | Teams that want **Cloud Project Envs (`.chattering/env.json`) right on the Hub server** and/or strict OS-level multi-tenant filesystem walls |
| **Option C: One-Paste Cloud-Init** (`cloud-init.yaml`) | ~5 min hands-off | Same as Option B (Unprivileged Hub + rootless Podman + AppArmor `bwrap`) + UFW firewall + automated daily verified backups | Fresh AWS / GCP / Hetzner / DigitalOcean Ubuntu 24.04 VM provisioning |

---

## Option A: Docker Compose + Caddy Automatic HTTPS (Fastest Hub + Remote Hands)

> **Honest scope note:** Path A launches the **Team Hub ("Brain")** in a hardened container (`cap_drop: ALL`, `no-new-privileges: true`) with `pi` bundled. Because it intentionally blocks nested container privileges inside the Hub container, **it does not run local Docker, Podman, or `bwrap` Cloud Project Envs inside the container itself**. Pair it with **Remote Hands** (`chattering node pair --mode server` / `--mode laptop`) for compute—or choose **Option B** or **Option C** below if you want Cloud Project Envs right on the Hub server.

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
- Keep `CHATTERING_DRAIN_GRACE_MS=3000` (default in `.env.example` and `docker-compose.yml`)
- Generate four distinct 32-byte hex vault master keys:
  ```bash
  for k in CHATTERING_ENV_VAULT_KEY CHATTERING_SECRETS_KEY CHATTERING_AI_GATEWAY_KEY CHATTERING_CONNECTORS_KEY; do
    printf '%s=%s\n' "$k" "$(openssl rand -hex 32)"
  done
  ```
- Optionally add Day-1 cloud API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `DEEPGRAM_API_KEY`, `ELEVENLABS_API_KEY`).
- Optional volume mounts in `docker-compose.yml`:
  - State defaults to the managed Docker named volume `chattering_state:/var/lib/chattering` (supported natively by `upgrade.sh --mode docker`). If you prefer a host bind mount, comment out `chattering_state`, pre-create `./data` owned by UID/GID 990, and uncomment `./data:/var/lib/chattering`.
  - To expose host-cloned private git repositories inside the Hub container for lightweight git/Pi work, uncomment `/srv/repos:/srv/repos` (ensure UID/GID 990 can read/write `/srv/repos`).

### 2. Start the Hub + Caddy
```bash
docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:7433/health
curl -fsS http://127.0.0.1:7433/ready
```

### 3. Get the Bootstrap Owner Token & Complete Setup Wizard
```bash
docker compose exec chattering cat /var/lib/chattering/cache/lan-token
```
1. Open `https://chattering.yourcompany.com` and sign in with the token above.
2. Open **Settings → team** and walk through the **Team setup wizard**:
   - Confirm Public HTTPS URL and copy the **OIDC Redirect URI** (`https://chattering.yourcompany.com/auth/sso/callback`) into Google Workspace / Okta / Microsoft Entra ID / Keycloak / Authentik.
   - Enter OIDC Issuer, Client ID, Client Secret, Allowed Email Domains (comma-separated, e.g. `yourcompany.com, legacy.com`), and Admin Groups.
   - Click **Test SSO Discovery** to verify `.well-known/openid-configuration` + JWKS live.
   - Choose `workspace-only` and click **Save Team Configuration**.

---

## Option B: Bare-Metal / VM systemd (`install-server.sh`, Unprivileged Hub + Local Cloud Project Envs)

For **Cloud Project Envs (rootless Podman & `bwrap`) right on the Hub server** and strict per-person Linux OS account walls (`design/120`):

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

*(Pass `--with-agent-clis` as well if you also want optional global Claude Code and Codex CLIs installed automatically; `pi` is always bundled and ready on Day 1.)*

What `install-server.sh` configures idempotently:
- Dedicated system account `chattering` (UID `< 1000`, `/usr/sbin/nologin`, NOT in `chattering-people` or `sudo`)
- Rootless Podman runtime packages (`podman`, `uidmap`, `slirp4netns`, `fuse-overlayfs`, best-effort) and a minimal safe AppArmor 4.0 userns profile at `/etc/apparmor.d/bwrap` (on Ubuntu 24.04+) so both rootless Podman and `worktree-bwrap` Cloud Project Envs work out of the box without disabling system-wide AppArmor
- `/var/lib/chattering/{config,data,cache,notes,people,runtime}` with `0700`/`0755` permissions and default POSIX ACLs
- Root-owned `/usr/local/bin/chattering-as` (`0755`) and `visudo`-validated `/etc/sudoers.d/chattering`
- `/etc/chattering/env` (`0640 root:chattering`) with four generated 32-byte hex vault master keys and `CHATTERING_DRAIN_GRACE_MS=3000`
- Hardened `/etc/systemd/system/chattering.service` (`CHATTERING_UNPRIVILEGED_HUB=1`)
- Caddy reverse proxy with unbuffered SSE (`flush_interval -1`) and WebSocket support
- Readiness report via `node scripts/hub-status.js`

To also use **Claude Code** or **Codex** directly on the Hub (if you did not pass `--with-agent-clis`):
```bash
sudo npm install -g @anthropic-ai/claude-code @openai/codex
```
Then open **Settings → agents** to confirm Chattering detects them (`pi` is bundled and ready on Day 1).

To add a human Linux user for per-person OS isolation:
```bash
sudo useradd -m -G chattering-people alice
sudo install -d -o alice -g alice -m 0750 /var/lib/chattering/people/alice/sessions
sudo setfacl -m u:chattering:rX /var/lib/chattering/people/alice /var/lib/chattering/people/alice/sessions
```
Then link `alice` in **Settings → people** (or configure `sso.provisioningMode = "os-account-helper"`).

---

## Option C: Cloud-Init (AWS / GCP / Hetzner / DigitalOcean)

1. Edit `deploy/server/cloud-init.yaml` and replace `chattering.example.com` and `ops@example.com` (optionally set `CHATTERING_WITH_AGENT_CLIS="1"` to also install Claude Code and Codex globally).
2. Paste into AWS EC2 User Data, GCP `user-data` metadata, DigitalOcean User Data, or Hetzner Cloud config when creating an Ubuntu 24.04 VM.
3. Wait ~3–5 minutes for bootstrap to complete (installs rootless Podman packages, AppArmor `bwrap` profile, `CHATTERING_DRAIN_GRACE_MS=3000`, UFW firewall, and daily verified backups), then inspect:
   ```bash
   sudo systemctl status chattering caddy chattering-backup.timer
   sudo cat /var/lib/chattering/cache/lan-token
   ```

---

## Cloning Your First Private Git Repository Onto the Hub

Cloud Project Environments work on a local repository path on disk (recommended: `/srv/repos/<repo>`). Use a dedicated read-only **GitHub Deploy Key** (or GitHub App token) to clone onto the Hub, while each engineer still pushes branches and PRs using their own personal `GH_TOKEN` and git author identity from **Settings → my tool credentials**:

```bash
# 1. Create /srv/repos and generate a read-only deploy key for the repo
sudo mkdir -p /srv/repos
sudo ssh-keygen -t ed25519 -f /etc/chattering/deploy-key-acme-web -N "" -C "chattering-hub-acme-web"
sudo cat /etc/chattering/deploy-key-acme-web.pub
# -> Paste this key in GitHub: Repo -> Settings -> Deploy keys -> Add deploy key (read-only)

# 2. Clone cleanly using that deploy key
sudo GIT_SSH_COMMAND="ssh -i /etc/chattering/deploy-key-acme-web -o IdentitiesOnly=yes" \
  git clone git@github.com:your-org/acme-web.git /srv/repos/acme-web

# 3. Grant group + default ACL permissions on Path B / C so every teammate in
#    chattering-people can create isolated git worktrees safely
sudo git -C /srv/repos/acme-web config core.sharedRepository group
sudo chgrp -R chattering-people /srv/repos
sudo chmod -R g+rwX /srv/repos
sudo setfacl -R -m g:chattering-people:rwx -d -m g:chattering-people:rwx /srv/repos
```

> **Docker-in-Docker / `supabase start` split pattern:** `.chattering/env.json` intentionally forbids mounting `docker.sock` or `podman.sock` (giving a sandbox access to the host container socket breaks isolation). Use **Cloud Project Envs** on the Hub for fast unit tests, typechecks, linting, builds, and Python/Node tasks, and pair a **Remote Hands Devbox (`chattering node pair --mode server`)** for full-stack multi-container workflows like `supabase start` or `docker compose up`.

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

### Docker Compose Backup & Restore (Default `chattering_state` Named Volume)
```bash
# 1. Take a verified online backup straight from the running container to ./backups/ on the host:
mkdir -p ./backups
TS="$(date -u +%Y%m%dT%H%M%SZ)"
docker compose -f deploy/server/docker-compose.yml exec -T chattering bash -c \
  'umask 0077 && f="/tmp/chattering-backup-'"$TS"'.tar.gz" && trap "rm -f $f" EXIT && bash /opt/chattering/deploy/server/backup-restore.sh backup --hub-dir /var/lib/chattering --out "$f" >&2 && bash /opt/chattering/deploy/server/backup-restore.sh verify "$f" >&2 && cat "$f"' \
  > "./backups/chattering-backup-${TS}.tar.gz"
chmod 0600 "./backups/chattering-backup-${TS}.tar.gz"

# 2. Restore a verified archive back into the Docker named volume (stops chattering first):
docker compose -f deploy/server/docker-compose.yml stop chattering
docker compose -f deploy/server/docker-compose.yml run --rm --no-deps -T --entrypoint bash chattering -c \
  'umask 0077 && f="/tmp/restore.tar.gz" && trap "rm -f $f" EXIT && cat > "$f" && bash /opt/chattering/deploy/server/backup-restore.sh verify "$f" && bash /opt/chattering/deploy/server/backup-restore.sh restore "$f" --hub-dir /var/lib/chattering --force' \
  < "./backups/chattering-backup-${TS}.tar.gz"
docker compose -f deploy/server/docker-compose.yml start chattering
curl -fsS http://127.0.0.1:7433/health && curl -fsS http://127.0.0.1:7433/ready
```

> **Reminder:** Keep `/etc/chattering/env` (or your `.env` containing `CHATTERING_ENV_VAULT_KEY`, `CHATTERING_SECRETS_KEY`, `CHATTERING_AI_GATEWAY_KEY`, and `CHATTERING_CONNECTORS_KEY`) backed up in your team password manager / KMS! If those keys live only in env vars, you need them to decrypt your vault files after restoring onto a brand-new host.

---

## Upgrades & Rollback

### Recommended: Drained Upgrade (`upgrade.sh`)
```bash
# Bare-metal / VM systemd preview & drained upgrade:
sudo bash /opt/chattering/deploy/server/upgrade.sh --dry-run
sudo bash /opt/chattering/deploy/server/upgrade.sh \
  --mode systemd --app-dir /opt/chattering --hub-dir /var/lib/chattering --wait-idle 300

# Docker Compose preview & drained upgrade (automatically backs up the named volume
# from inside the running container to --backup-dir, or reads a host bind mount if present):
bash deploy/server/upgrade.sh \
  --mode docker --compose-dir deploy/server --backup-dir ./backups --dry-run
bash deploy/server/upgrade.sh \
  --mode docker --compose-dir deploy/server --backup-dir ./backups --wait-idle 300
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

### Manual Docker Compose Upgrade (Without `upgrade.sh`)
```bash
cd chattering/deploy/server
git pull --ff-only
docker compose up -d --build
```
