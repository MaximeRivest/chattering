# Self-Hosting Chattering for Startups & Teams

*Chattering by Rockfrog · Operator & Founder Guide*

This guide walks you from a brand-new Linux server to a private Chattering workspace built for a team of **3 to 50 people**.

By the end, everyone on your team will sign in with their regular company account, share company-paid AI models with live spending limits, and run code inside identical cloud workspaces. Along the way, you can plug in a team GPU server, let engineers link a folder on their own laptop, pull in company Slack channels, GitHub repos, and shared inboxes, record calls without meeting bots, and handle offboarding, backups, and upgrades safely.

Every command, environment variable, route, and button name below matches the live codebase.

---

## Contents

1. [How the Pieces Fit Together](#how-the-pieces-fit-together)
2. [Step 1 — Launch Your Team Hub (15 Minutes)](#step-1--launch-your-team-hub-15-minutes)
3. [Step 2 — First Sign-In and Team Setup Wizard](#step-2--first-sign-in-and-team-setup-wizard)
4. [Step 3 — Company AI Gateway, Budgets, and Personal Tool Credentials](#step-3--company-ai-gateway-budgets-and-personal-tool-credentials)
5. [Step 4 — Standardize Project Environments (Default Cloud Compute)](#step-4--standardize-project-environments-default-cloud-compute)
6. [Step 5 — Plug In GPU Servers and Optional Laptop Bridges (Zero SSH)](#step-5--plug-in-gpu-servers-and-optional-laptop-bridges-zero-ssh)
7. [Step 6 — Connect Company Slack, GitHub, Email, and Safe Team Automations](#step-6--connect-company-slack-github-email-and-safe-team-automations)
8. [Step 7 — Voice, Meetings, and Semantic Search (Day-1 Cloud to Day-30 Own GPU)](#step-7--voice-meetings-and-semantic-search-day-1-cloud-to-day-30-own-gpu)
9. [Step 8 — Day-2 Operations: Offboarding, Audit Logs, Backups, and Upgrades](#step-8--day-2-operations-offboarding-audit-logs-backups-and-upgrades)
10. [Security Prerequisites and Honest Trade-Offs](#security-prerequisites-and-honest-trade-offs)
11. [Appendix — Try the Whole Stack Locally in 5 Minutes](#appendix--try-the-whole-stack-locally-in-5-minutes)

---

## How the Pieces Fit Together

A team Chattering installation separates the coordination server, the machines that run code, and the optional speech and search services into **three clean layers**.

In front of everything sits **Caddy**, a web server that acts as your front door on the internet. It fetches your site's security certificate automatically—giving browsers the padlock icon (HTTPS for pages and WSS for live two-way updates)—and hands traffic safely to Chattering inside the server.

Inside that front door sits the **Team Hub**, which is a single Node.js program backed by **SQLite**—a fast database stored in ordinary files on disk, so you never have to run or tune a separate database server. Chattering opens SQLite in Write-Ahead Logging (**WAL**) mode so many teammates can read at once while writes are happening.

```text
                    Front Door: Caddy (ports 80 & 443 · HTTPS / WSS)
                                           │
┌──────────────────────────────────────────▼──────────────────────────────────────────┐
│ 1. TEAM HUB ("Brain") — single Node.js + SQLite WAL server                          │
│    • Company sign-in (OIDC SSO), group sync, instant offboarding, audit log         │
│    • Company AI Gateway (short-lived cgw_ passes, live budgets & circuit breakers)  │
│    • Encrypted write-only vaults (AI keys, personal work tokens, dev secrets)       │
│    • Two-lane Signals (hard wall between Personal Private and Team Shared)          │
└───────────┬───────────────────────────────┬─────────────────────────────┬───────────┘
            │                               │                             │
            ▼                               ▼                             ▼
┌──────────────────────┐       ┌──────────────────────────┐    ┌──────────────────────┐
│ 2. COMPUTE ("Hands") │       │ 2b. REMOTE HANDS (opt.)  │    │ 3. AI SERVICES       │
│                      │       │ outbound WSS · zero SSH  │    │                      │
│ • Cloud Project Envs │       │ • Shared GPU / build box │    │ • Day 1 (0 GPUs):    │
│   (Docker, Podman,   │       │   (--mode server, team)  │    │   OpenAI, Deepgram,  │
│    or bwrap)         │       │ • Opt-in laptop bridge   │    │   ElevenLabs         │
│ • Per-person Linux   │       │   (--mode laptop, only   │    │ • Day 30 (1 GPU):    │
│   accounts (bare VM) │       │    the owner can see it) │    │   deploy/gpu-services│
└──────────────────────┘       └──────────────────────────┘    └──────────────────────┘
```

### Choose Your Hub Topology First

Before you launch, decide whether you want coding workspaces to run right on the Hub server itself or on separate machines. There are three supported setups:

| Setup Path | Setup Time | Isolation & Compute Model | Best For |
|---|---:|---|---|
| **Path A: Docker Compose + Caddy** (`deploy/server/docker-compose.yml`) | ~5–15 min | Runs the Team Hub ("Brain") inside a sealed non-root container (`chattering`, UID 990, `cap_drop: ALL`, `no-new-privileges: true`), paired with **Remote Hands** (team GPU/devbox servers or laptops) and lightweight local git/Pi runs. Does **not** run nested Docker, Podman, or `bwrap` Cloud Project Environments inside the Hub container. | Fastest cloud Hub launch with nothing to install on the host, when heavier builds and containers run on paired Remote Hands machines |
| **Path B: Bare-Metal / Linux VM systemd** (`deploy/server/install-server.sh`) | ~10–15 min | Full **Unprivileged Hub** (`CHATTERING_UNPRIVILEGED_HUB=1`): a locked-down `chattering` system user, a root-owned helper (`/usr/local/bin/chattering-as`), a separate real Linux account (`%chattering-people`) per teammate, **plus rootless Podman and Ubuntu 24.04 AppArmor-ready `bwrap`** installed automatically | Teams that want **Cloud Project Environments (`.chattering/env.json`) right on the Hub server** and/or hard operating-system walls where the Hub cannot read anyone's `/home/*` folder |
| **Path C: One-Paste Cloud-Init** (`deploy/server/cloud-init.yaml`) | ~5 min hands-off | Same as Path B (Unprivileged Hub + rootless Podman + AppArmor `bwrap`), plus a pre-configured UFW firewall and daily verified backups (`chattering-backup.timer`) | Brand-new Ubuntu 24.04 virtual machines on AWS EC2, GCP Compute Engine, DigitalOcean, or Hetzner Cloud |

> **An honest distinction between Docker and a Linux VM install:** Path A runs Chattering inside a sealed container that intentionally drops all Linux capabilities (`cap_drop: ALL`, `no-new-privileges: true`) and does not install Docker or Podman inside the container. That keeps the Hub container small and locked down—great when you pair it with Remote Hands servers or laptops and lightweight local git/Pi runs—but it means **Path A cannot run nested Docker, Podman, or `bwrap` Cloud Project Environments inside the Hub container itself**, nor switch between host Linux accounts via `sudo chattering-as`. If your team wants **Cloud Project Environments (rootless Podman or `bwrap`) right on the Hub server**, or hard Linux user-ID walls between teammates, choose **Path B** or **Path C**.

---

## Step 1 — Launch Your Team Hub (15 Minutes)

### Prerequisites (All Paths)

- **A Linux server or virtual machine:** Ubuntu 24.04 LTS or Debian 12+ (x86_64 or arm64). Starting with 2–4 vCPU and 4–8 GB of RAM is plenty; give it more CPU and memory if you plan to run local Cloud Project Environments (Podman/`bwrap` on Paths B & C) on the same box.
- **A domain name:** Point your chosen domain (using a DNS `A` or `AAAA` record for an address like `chattering.yourcompany.com`) to the server's public IP address.
- **Firewall rules:** Open ports `80/tcp` (so Caddy can verify your domain and redirect plain HTTP to HTTPS), `443/tcp` (HTTPS and live WebSockets), `443/udp` (HTTP/3), and `22/tcp` (SSH for server administration, or restrict SSH to your private VPN). **Never open port `7433` or `7435` to the public internet.** Both installation paths bind Chattering's internal ports privately behind Caddy.

### Hosting Provider Quick-Starts

Expand your hosting provider below for the exact starter machine size, console menu names, firewall rules, and DNS setup before choosing Path A, Path B, or Path C. *(Want interactive selectors and live command personalization? Open [`docs/self-hosting-for-teams.html`](./self-hosting-for-teams.html) in any browser.)*

<details>
<summary><strong>Hetzner Cloud</strong> — Best value for startups (<code>CX32</code> or <code>CPX31</code>, Ubuntu 24.04)</summary>

1. In **Hetzner Cloud Console**, click **Add Server**, pick a location near your team, choose **Ubuntu 24.04**, and select `CX32` (4 vCPU, 8 GB RAM) or `CPX31` (4 AMD vCPU, 8 GB RAM).
2. Attach your SSH key. If you use **Path C (One-Paste Cloud-Init)** below, scroll to **Cloud config** and paste your updated `cloud-init.yaml` right into the box.
3. Open **Firewalls → Create Firewall**, attach it to the server, and allow inbound `80/tcp`, `443/tcp`, `443/udp`, and `22/tcp` (or restrict `22/tcp` to your office/VPN IP). Leave `7433` and `7435` closed.
4. Copy the server's public IPv4 address and create a DNS `A` record pointing `chattering.yourcompany.com` to that IP (plus an `AAAA` record if you use IPv6).

> **Security note:** Hetzner exposes an internal metadata endpoint at `169.254.169.254`. Chattering blocks it automatically in its outbound web clients, and on Linux Systemd / Cloud-Init servers you can also block `169.254.169.254` for the `chattering` system user at the host firewall.

</details>

<details>
<summary><strong>DigitalOcean</strong> — Droplet <code>2 vCPU / 4 GB</code> (Ubuntu 24.04)</summary>

1. In the **DigitalOcean Control Panel**, click **Create → Droplets**, pick a region near your team, choose **Ubuntu 24.04 (LTS) x64**, and pick the `2 vCPU / 4 GB` plan (step up to `4 vCPU / 8 GB` if running local Cloud Project Environments on the Hub).
2. Choose **SSH Key** authentication. If you use **Path C (One-Paste Cloud-Init)** below, expand **Advanced Options**, check **Add Initialization scripts (User Data)**, and paste your updated `cloud-init.yaml`.
3. Open **Networking → Firewalls**, create a **DigitalOcean Cloud Firewall**, attach your Droplet, and allow inbound `80/tcp`, `443/tcp`, `443/udp`, and `22/tcp` (ideally limited to your office/VPN IP). Keep `7433` and `7435` closed.
4. Create a DNS `A` record pointing `chattering.yourcompany.com` to the Droplet's public IPv4 address (under **Networking → Domains** or at your DNS provider).

> **Security note:** Droplets expose internal metadata at `169.254.169.254`. Chattering blocks metadata addresses on outbound requests, and adding an outbound host firewall rule blocking `169.254.169.254` for the `chattering` user adds defense in depth.

</details>

<details>
<summary><strong>OVHcloud</strong> — Public Cloud instance (<code>b3-8</code> / <code>d2-4</code>) or VPS (Ubuntu 24.04)</summary>

1. In the **OVHcloud Control Panel**, open **Public Cloud → Instances → Create an instance** (or **Bare Metal Cloud → VPS**), choose **Ubuntu 24.04**, pick at least `2–4 vCPU / 4–8 GB RAM`, and attach your SSH key.
2. On Public Cloud instances, expand **Configure your instance → Post-installation script** (User Data) to paste `cloud-init.yaml` for hands-off installation. *(Classic OVH VPS plans skip cloud-init User Data—boot Ubuntu first, then run Path A Docker Compose or Path B Linux Systemd below.)*
3. Allow inbound `80/tcp`, `443/tcp`, `443/udp`, and `22/tcp` in your **OpenStack Security Group** (Public Cloud) or **IP → Network Firewall** (VPS), keeping `7433` and `7435` closed.
4. Create a DNS `A` record pointing `chattering.yourcompany.com` to the server's public IPv4 address.

> **Security note:** OVH Public Cloud runs OpenStack metadata on `169.254.169.254`, which Chattering blocks in its outbound web clients. On Systemd installs, you can also block that address for the `chattering` user at the host firewall.

</details>

<details>
<summary><strong>AWS (EC2)</strong> — <code>t3.medium</code> or <code>t4g.medium</code> (Ubuntu 24.04 + IMDSv2 hardening)</summary>

1. In the **AWS EC2 Console**, click **Launch instance**, choose **Ubuntu Server 24.04 LTS**, pick `t3.medium` (x86_64) or `t4g.medium` (ARM64 Graviton, lower cost)—or `t3.large`/`t4g.large` if running local Cloud Project Environments on the Hub—with a 30+ GB `gp3` disk.
2. Under **Network settings → Firewall (security groups)**, allow inbound `80/tcp`, `443/tcp`, `443/udp`, and `22/tcp` (restrict `22/tcp` to your office/VPN IP, or skip port `22` if you connect via AWS Systems Manager). Never open `7433` or `7435`.
3. Expand **Advanced details** and lock down AWS metadata right before launch: set **Metadata version** to `V2 only (token required)` and set **Metadata response hop limit** to `1`.
4. Still under **Advanced details**, scroll to **User data** to paste your updated `cloud-init.yaml` (or leave it empty if you prefer Path A Docker Compose or Path B `install-server.sh`).
5. Attach an **Elastic IP** (a fixed public address so reboots never change your IP) and create an `A` record in **Route 53** (or your DNS host) pointing `chattering.yourcompany.com` to it.

> **Why that IMDSv2 click matters:** AWS virtual machines hand out temporary IAM credentials at `169.254.169.254`. Setting **V2 only (token required)** with **hop limit: 1** stops Docker containers and sandboxes from reaching those credentials, backing up Chattering's built-in metadata block at the cloud layer too.

</details>

<details>
<summary><strong>Google Cloud (GCP)</strong> — <code>e2-standard-2</code> (Ubuntu 24.04)</summary>

1. In **Google Cloud Console → Compute Engine → VM instances → Create instance**, pick `e2-standard-2` (2 vCPU, 8 GB RAM) and set the boot disk to **Ubuntu 24.04 LTS** (30+ GB).
2. Under **Networking → Network interfaces → External IPv4 address**, reserve a static IP so restarts never change your address.
3. Under **Firewall**, check **Allow HTTP traffic** (`80/tcp`) and **Allow HTTPS traffic** (`443/tcp`), then add a **VPC Firewall rule** allowing `udp:443` (HTTP/3) on the `https-server` tag. Keep `7433` and `7435` closed.
4. For **Path C (One-Paste Cloud-Init)**, open **Advanced options → Management → Metadata**, click **Add item** with key `user-data`, and paste your updated `cloud-init.yaml`. *(Note: **Management → Automation → Startup script** runs plain shell scripts on every boot, whereas metadata key `user-data` runs `#cloud-config` cleanly once on first boot.)*
5. Create a DNS `A` record in **Cloud DNS** (or your DNS host) pointing `chattering.yourcompany.com` to the static external IP.

> **Security note:** Avoid attaching a broad default Compute Engine service account to the Hub VM. Chattering blocks `metadata.google.internal` and `169.254.169.254` in outbound clients, and keeping IAM permissions minimal ensures the VM holds no unnecessary cloud keys.

</details>

<details>
<summary><strong>Microsoft Azure</strong> — <code>Standard_B2ms</code> (Ubuntu 24.04)</summary>

1. In the **Azure Portal**, open **Virtual machines → Create → Azure virtual machine**, choose **Ubuntu Server 24.04 LTS**, pick size `Standard_B2ms` (2 vCPU, 8 GB RAM), and add your SSH public key.
2. On the **Networking** tab, assign a **Static** public IP and add inbound rules in your **Network Security Group (NSG)** for `80/tcp`, `443/tcp`, `443/udp`, and `22/tcp` (restrict `22/tcp` to your office/VPN IP or Azure Bastion). Keep `7433` and `7435` closed.
3. On the **Advanced** tab, paste your updated `cloud-init.yaml` into **Custom data** if you choose **Path C (One-Paste Cloud-Init)** below (or leave it empty for Docker Compose / `install-server.sh`).
4. Create a DNS `A` record in **Azure DNS** (or your DNS host) pointing `chattering.yourcompany.com` to the VM's static public IP.

> **Security note:** Azure exposes instance metadata at `169.254.169.254` (`metadata.azure.internal`). Chattering blocks both automatically in outbound clients; also avoid assigning broad Managed Identity roles to the Hub VM.

</details>

<details>
<summary><strong>Bare Metal / Office Server</strong> — Linux box, NUC, or rack server (Ubuntu 24.04 / Debian 12+)</summary>

1. Install **Ubuntu 24.04 LTS** or **Debian 12+** (x86_64 or arm64) and assign a **static LAN IP** (via a DHCP reservation on your router or `/etc/netplan/`).
2. Choose how your team reaches the Hub:
   - **Public HTTPS (reachable from anywhere):** Point a DNS `A` record for `chattering.yourcompany.com` to your office's static public IP and port-forward `80/tcp`, `443/tcp`, and `443/udp` on your router to the server's LAN IP. Caddy fetches real Let's Encrypt certificates automatically. Never port-forward `7433` or `7435`.
   - **Private network only (zero public ports):** Leave your router closed and connect teammates over **Tailscale** or your office **WireGuard/VPN**—use Tailscale HTTPS (`tailscale cert` / `tailscale serve`) or Caddy with DNS-01 / internal TLS so browsers still get real HTTPS and WebSockets.
3. Use **Path B (Linux Systemd / Unprivileged Hub)**—recommended on bare metal for strict per-person Linux accounts—or **Path A (Docker Compose + Caddy)** below. *(Path C Cloud-Init is for brand-new cloud VMs rather than existing office machines.)*

> **Bonus on office hardware:** If this server already has an 8–12 GB NVIDIA GPU, you can run Step 7's local speech and semantic search stack right beside the Hub—just bind those helper services to your private loopback or VPN address, never to the public internet.

</details>

---

### Path A — Docker Compose + Caddy Automatic HTTPS (Fastest Hub + Remote Hands)

This path only needs Docker Engine and Docker Compose v2 on your server. It is the fastest way to launch the **Team Hub ("Brain")** alongside **Remote Hands** (team GPU/devbox servers or laptops in Step 5) and lightweight local git/Pi runs.

> **Before choosing Path A:** Because `docker-compose.yml` strips all Linux privileges (`cap_drop: ALL`, `no-new-privileges: true`) and does not run container-in-container daemons, **Cloud Project Environments (rootless Podman or `bwrap`) do not run inside the Hub container itself**. If you want Cloud Project Environments right on your Hub VM, use **Path B** or **Path C** below instead.

First, download the repository and create a private `.env` file (`chmod 0600` makes it readable only by your user):

```bash
git clone https://github.com/MaximeRivest/chattering.git
cd chattering/deploy/server
cp .env.example .env
chmod 0600 .env
```

Chattering stores sensitive secrets in four separate encrypted vaults—one each for project dev secrets, auxiliary AI service keys, pooled company AI keys, and company connector tokens. Generate four distinct 32-byte random master keys (64 hex characters each) so every vault has its own padlock:

```bash
for k in CHATTERING_ENV_VAULT_KEY CHATTERING_SECRETS_KEY CHATTERING_AI_GATEWAY_KEY CHATTERING_CONNECTORS_KEY; do
  printf '%s=%s\n' "$k" "$(openssl rand -hex 32)"
done
```

Open `.env` and fill in your domain, email, vault keys, and any Day-1 cloud AI keys you already have. Setting `CHATTERING_DRAIN_GRACE_MS=3000` tells Chattering to give live requests three seconds to finish cleanly whenever Caddy or Docker restarts the server:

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

Build and start the Hub and Caddy in the background:

```bash
docker compose up -d --build
docker compose ps
```

Next, test Chattering on **loopback** (`127.0.0.1`—the server's private address for talking only to itself), and print your one-time bootstrap owner token so you can sign in for the first time:

```bash
curl -fsS http://127.0.0.1:7433/health
curl -fsS http://127.0.0.1:7433/ready
docker compose exec chattering cat /var/lib/chattering/cache/lan-token
```

You should see two healthy replies:
- `/health` confirms the process is alive: `{"ok":true}`
- `/ready` confirms it is ready for traffic and shows live agent runs: `{"ok":true,"ready":true,"draining":false,"activeRuns":0}`

*(Storage tip: `docker-compose.yml` stores Hub state in the managed Docker volume `chattering_state:/var/lib/chattering`, and `upgrade.sh --mode docker` backs it up straight from inside the container. If you prefer a host folder instead—or want to mount host-cloned private git repos at `/srv/repos` for lightweight local git/Pi runs—see the commented-out `./data:/var/lib/chattering` and `/srv/repos:/srv/repos` lines in `deploy/server/docker-compose.yml`.)*

---

### Path B — Bare-Metal / Linux VM systemd (`install-server.sh`, Unprivileged Hub + Cloud Project Envs)

On a regular Linux server (Ubuntu 24.04 LTS, Debian 12+, or RHEL/Fedora), `deploy/server/install-server.sh` sets up a full **Unprivileged Hub** managed by `systemd`, Linux's built-in service manager that keeps programs running in the background and restarts them after reboots. It also prepares the host to run **Cloud Project Environments** right on the Hub. The script is safe to re-run (idempotent) if you ever need to repeat it.

Here is what the installer builds on your machine:
- A dedicated system user named `chattering` (UID `< 1000`, login shell `/usr/sbin/nologin`, kept out of `chattering-people` and `sudo`) so the web server has no access to personal `/home` folders.
- **Rootless Podman** (`podman`, `uidmap`, `slirp4netns`, `fuse-overlayfs`, best-effort) and a minimal, targeted **AppArmor profile** at `/etc/apparmor.d/bwrap` on Ubuntu 24.04+—allowing `bwrap` user namespaces for `worktree-bwrap` sandboxes without disabling system-wide AppArmor.
- Node.js 24 (if not already installed) and the Hub's directories at `/var/lib/chattering/{config,data,cache,notes,people,runtime}` with tight `0700`/`0755` permissions and fine-grained Linux permission rules (POSIX ACLs).
- A small root-owned launcher at `/usr/local/bin/chattering-as` (`0755`) plus a `visudo`-checked `/etc/sudoers.d/chattering` rule that lets the Hub run each person's tools strictly under *their own* Linux account.
- An environment file at `/etc/chattering/env` (`0640 root:chattering`) with four random 32-byte vault master keys and `CHATTERING_DRAIN_GRACE_MS=3000` set automatically, a background service at `/etc/systemd/system/chattering.service` with `CHATTERING_UNPRIVILEGED_HUB=1`, and Caddy configured with unbuffered live streaming (`flush_interval -1`) and WebSocket support. At the end, it runs `scripts/hub-status.js` to confirm every permission check passes.

Clone the repo to `/opt/chattering`, optionally preview what the script will do with `--dry-run`, and then run the real install (add `--with-agent-clis` if you also want optional global Claude Code and Codex CLIs installed right away):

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

# Run the real install (append --with-agent-clis to also install Claude Code & Codex globally)
sudo bash deploy/server/install-server.sh \
  --app-dir /opt/chattering \
  --hub-dir /var/lib/chattering \
  --domain chattering.yourcompany.com \
  --email ops@yourcompany.com \
  --with-caddy
```

> **Back up your vault keys separately:** `install-server.sh` automatically generates all four vault master keys (`CHATTERING_ENV_VAULT_KEY`, `CHATTERING_SECRETS_KEY`, `CHATTERING_AI_GATEWAY_KEY`, and `CHATTERING_CONNECTORS_KEY`) and sets `CHATTERING_DRAIN_GRACE_MS=3000` inside `/etc/chattering/env`—kept outside `/var/lib/chattering`. Copy `/etc/chattering/env` into your team password manager or KMS right away so you can decrypt backups on a brand-new server later. Whenever you edit `/etc/chattering/env`, apply it with `sudo systemctl restart chattering`.

Now check that the Hub is healthy, run the unprivileged-hub self-check as the `chattering` user, and print your bootstrap owner token:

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

To give a teammate their own Linux account (including yourself as the Hub owner when running in Unprivileged Hub mode), add them to the `chattering-people` group, create their transcript folder, and grant the `chattering` service read-only permission (`setfacl`) to that folder alone:

```bash
sudo useradd -m -G chattering-people alice
sudo install -d -o alice -g alice -m 0750 /var/lib/chattering/people/alice/sessions
sudo setfacl -m u:chattering:rX /var/lib/chattering/people/alice /var/lib/chattering/people/alice/sessions
```

Next, link `alice` inside **Settings → people** in the browser—or let Chattering create Linux accounts automatically on first company sign-in using `provisioningMode: os-account-helper` in Step 2.

---

### Path C — One-Paste Cloud-Init (Hetzner / DigitalOcean / OVH / AWS / GCP / Azure)

Cloud-Init is a startup script that cloud providers run automatically the first time a new virtual machine boots. *(If you are installing on a bare-metal or office server rather than a fresh cloud VM, use **Path A** or **Path B** above instead.)*

1. Open [`deploy/server/cloud-init.yaml`](../deploy/server/cloud-init.yaml) and replace `chattering.example.com` and `ops@example.com` under `/etc/chattering/bootstrap.conf`.
2. Paste that file into Hetzner Cloud config, DigitalOcean User Data, OVHcloud Public Cloud Post-installation script, AWS EC2 User Data, GCP `user-data` metadata, or Azure Custom data when creating a fresh Ubuntu 24.04 LTS server.
3. Give the machine 3 to 5 minutes to finish installing, then SSH in and confirm everything is up:

```bash
tail -n 40 /var/log/cloud-init-output.log
sudo systemctl status chattering caddy chattering-backup.timer --no-pager
curl -fsS http://127.0.0.1:7433/health && echo ""
curl -fsS http://127.0.0.1:7433/ready && echo ""
sudo cat /var/lib/chattering/cache/lan-token
```

On top of the full Path B install (including rootless Podman, the Ubuntu 24.04 AppArmor `bwrap` profile, and `CHATTERING_DRAIN_GRACE_MS=3000`), Cloud-Init turns on Ubuntu's UFW firewall (allowing only `22/tcp`, `80/tcp`, `443/tcp`, and `443/udp`) and enables `chattering-backup.timer` to run verified online backups every day at `03:15 UTC`. *(Set `CHATTERING_WITH_AGENT_CLIS="1"` inside `bootstrap.conf` before pasting if you also want Claude Code and Codex installed on first boot.)*

### Agent Harnesses Ready on Day 1 (and Optional CLIs)

Every fresh Chattering Hub bundles **`pi`** inside its runtime, so you can start conversations and run coding agents on Day 1 with zero extra CLI installs.

To also run **Claude Code** (`claude`) or **Codex** (`codex`) directly on a Linux Hub (Paths B & C) or a Remote Hands server, install them globally once—or pass `--with-agent-clis` to `install-server.sh`:

```bash
sudo npm install -g @anthropic-ai/claude-code @openai/codex
```

Then open **Settings → agents** in the browser to confirm Chattering detects each CLI. *(Antigravity `agy` and Muse `muse` are likewise optional native CLIs detected automatically whenever installed on the Hub or on a paired Remote Hands machine. On Path A Docker Compose, `pi` is ready inside the container, while optional CLIs run on your paired Remote Hands servers or laptops.)*

---

## Step 2 — First Sign-In and Team Setup Wizard

1. Open `https://chattering.yourcompany.com` in your browser.
2. Paste the bootstrap owner token from Step 1 into the **token** field and click **open Chattering**. Your browser stores a sign-in cookie so you stay logged in. *(If you installed a bare-metal Unprivileged Hub, link your own Linux account under **Settings → people** right after finishing Team settings.)*
3. Open **Settings** (press `,` or click your initials) and choose **team** in the left navigation.

At the top of **Settings → team**, the **Deployment & readiness checklist** checks six live pieces of your setup:
- `Public domain & HTTPS`
- `Hub & tenant isolation`
- `Company SSO (OIDC)`
- `AI model providers & auxiliary services`
- `Cloud project environments`
- `Backups & SQLite WAL health`

### Connect Your Company Sign-In (OIDC SSO)

Single Sign-On (**SSO**) lets teammates log in with their existing company email instead of juggling another password. The service that checks their identity—Google Workspace, Microsoft Entra ID, Okta, Authentik, or Keycloak—is called your **Identity Provider** (IdP), and **OpenID Connect (OIDC)** is the standard way web apps talk to it.

Expand your login provider below for exact console steps and copy-ready URLs—or expand **No SSO yet (Invite links)** to get your first teammates in within two minutes and add SSO later:

<details>
<summary><strong>Google Workspace</strong> — OAuth 2.0 Web Client (Issuer <code>https://accounts.google.com</code>)</summary>

- **OIDC issuer URL:** `https://accounts.google.com`
- **Authorized redirect URI (OIDC Redirect URI):** `https://chattering.yourcompany.com/auth/sso/callback`
- **Scopes requested by Chattering:** `openid email profile`

1. Open **Google Cloud Console** (signed in to your Workspace organization) → **APIs & Services → OAuth consent screen** (or **Google Auth Platform → Audience**) and set the user type to **Internal** so only people in your company directory can sign in.
2. Go to **APIs & Services → Credentials → + Create Credentials → OAuth client ID** and choose **Web application**.
3. Under **Authorized redirect URIs**, paste `https://chattering.yourcompany.com/auth/sso/callback` and click **Create**.
4. Copy the generated **Client ID** and **Client secret** into Chattering's **Team setup wizard** below, set **OIDC issuer URL** to `https://accounts.google.com`, and set **Allowed email domains** to your company domain (or a comma-separated list such as `yourcompany.com, legacy.com`).

> **Good to know for Google Workspace:** Standard Google OIDC ID tokens do not carry Workspace group memberships, and Google does not support RFC 8936 Back-Channel Logout. Leave **Enable OIDC Back-Channel Logout endpoint** unchecked, manage team groups and admin roles inside **Settings → people**, and use **Offboard…** in **Settings → team** when someone leaves.

</details>

<details>
<summary><strong>Microsoft Entra ID (Azure AD)</strong> — App Registrations (Single Tenant)</summary>

- **OIDC issuer URL:** `https://login.microsoftonline.com/<tenant-id>/v2.0`
- **Web Redirect URI (OIDC Redirect URI):** `https://chattering.yourcompany.com/auth/sso/callback`
- **OIDC Back-Channel Logout URL (RFC 8936):** `https://chattering.yourcompany.com/auth/sso/backchannel-logout`
- **Scopes requested by Chattering:** `openid email profile`

1. Open **Microsoft Entra admin center** (or Azure Portal → **Microsoft Entra ID**) → **App registrations → New registration**.
2. Choose **Accounts in this organizational directory only (Single tenant)**. Under **Redirect URI**, select **Web** and paste `https://chattering.yourcompany.com/auth/sso/callback`.
3. From **Overview**, copy **Application (client) ID** and **Directory (tenant) ID** to form your issuer URL (`https://login.microsoftonline.com/<tenant-id>/v2.0`).
4. Open **Certificates & secrets → Client secrets → New client secret** and copy the secret **Value** (not the Secret ID) into Chattering.
5. *(Optional group sync)* Open **Token configuration → Add groups claim**, select **Security groups**, and include them in the **ID** token so Chattering's `groups` claim and **Admin groups** map automatically.

> **Logout URL note:** Entra's **Authentication** pane displays a **Front-channel logout URL** box, whereas Chattering implements server-to-server RFC 8936 **Back-Channel Logout** at `https://chattering.yourcompany.com/auth/sso/backchannel-logout` (leave front-channel logout blank unless an intermediate proxy handles it, check **Enable OIDC Back-Channel Logout endpoint** if you configure back-channel logout, and always use **Offboard…** in **Settings → team** for immediate revocation).

</details>

<details>
<summary><strong>Okta</strong> — OIDC Web Application + Groups Claim + Back-Channel Logout</summary>

- **OIDC issuer URL:** `https://<your-org>.okta.com/oauth2/default` *(or your custom auth server)*
- **Sign-in redirect URI (OIDC Redirect URI):** `https://chattering.yourcompany.com/auth/sso/callback`
- **Backchannel logout URI:** `https://chattering.yourcompany.com/auth/sso/backchannel-logout`
- **Scopes requested by Chattering:** `openid email profile`

1. In the **Okta Admin Console**, go to **Applications → Applications → Create App Integration**, pick **OIDC - OpenID Connect**, and choose **Web Application**.
2. Paste `https://chattering.yourcompany.com/auth/sso/callback` into **Sign-in redirect URIs** and assign the groups or people who should have access.
3. Copy **Client ID** and **Client secret** into the wizard below, and set **OIDC issuer URL** to `https://<your-org>.okta.com/oauth2/default` (or your custom authorization server).
4. To sync teams automatically, open **Sign On → OpenID Connect ID Token → Edit** (or your authorization server's **Claims** tab) and emit a **Groups claim** named `groups` inside the **ID token**.
5. Under **General → Logout**, enable **Backchannel logout** with URI `https://chattering.yourcompany.com/auth/sso/backchannel-logout`, then check **Enable OIDC Back-Channel Logout endpoint** in Chattering.

</details>

<details>
<summary><strong>Authentik / Keycloak</strong> — Self-Hosted OIDC Provider + Groups Claim</summary>

- **Authentik issuer URL:** `https://<authentik-host>/application/o/<app-slug>`
- **Keycloak issuer URL:** `https://<keycloak-host>/realms/<realm>`
- **Redirect URI (OIDC Redirect URI):** `https://chattering.yourcompany.com/auth/sso/callback`
- **Back-Channel Logout URI:** `https://chattering.yourcompany.com/auth/sso/backchannel-logout`
- **Scopes requested by Chattering:** `openid email profile`

1. **Authentik:** Create an **OAuth2/OpenID Provider** paired with an **Application** (**Confidential** client, Redirect URI `https://chattering.yourcompany.com/auth/sso/callback`, scopes `openid`, `email`, `profile`). Authentik emits a `groups` claim automatically via its default profile mapping and supports RFC 8936 Back-Channel Logout.
2. **Keycloak:** Create an **OpenID Connect** client with **Client authentication** enabled and **Valid redirect URIs** set to `https://chattering.yourcompany.com/auth/sso/callback`.
3. In Keycloak, open **Client scopes → `<client>`-dedicated → Add mapper → By configuration → Group Membership**: set **Token Claim Name** to `groups`, turn **Full group path** off, and enable **Add to ID token**. Under **Settings → Logout settings**, set **Backchannel logout URL** to `https://chattering.yourcompany.com/auth/sso/backchannel-logout`.
4. Copy your **Client ID**, **Client secret**, and **OIDC issuer URL** into the Chattering wizard below.

> **Private-network friendly:** Chattering's OIDC client intentionally allows private office or Tailscale addresses (as long as the issuer uses `https://`), so an internal Authentik or Keycloak server works without exposing it to the public internet.

</details>

<details>
<summary><strong>No SSO yet (Invite links)</strong> — Start in 2 minutes, turn on SSO later with zero data loss</summary>

Do not wait on IT tickets to get your first teammates working. You can onboard everyone right now with one-time invite links and switch on SSO later:

1. In **Settings → team**, confirm **Public HTTPS URL** (`https://chattering.yourcompany.com`), set **Tenant isolation** to **Per-person walls (sandboxed non-admins)**, optionally enter a starting **Default monthly limit ($ est.)**, leave the OIDC fields blank, and click **Save Team Configuration**.
2. Open **Settings → people** in the left sidebar and click **add a person** for each teammate. Chattering creates their account and displays a one-time link (shown only once) with a **copy** button.
3. Send each teammate their private link. Opening it keeps that browser signed in as them automatically. To sign them in on a phone or second laptop later, click **new device link** beside their name. You can also assign team groups (**groups**) or promote another admin (**make admin**) right here.
4. **Turning on SSO later without losing anyone's data:** Return to **Settings → team** and connect Google Workspace, Microsoft Entra ID, Okta, or Authentik/Keycloak whenever you are ready. Every conversation, note, and workspace stays untouched. After an existing teammate signs in once through SSO, open **Settings → people**, click **merge into…** on their earlier invite entry, and merge it into their new SSO-linked entry—preserving their SSO login, groups, sessions, project permissions, and authorship history in one step.

</details>

Inside the **Team setup wizard** card (when configuring OIDC SSO):

1. **Public HTTPS URL:** Confirm `https://chattering.yourcompany.com` (this locks automatically when `CHATTERING_PUBLIC_URL` is set in your server environment).
2. Click **Copy** beside **OIDC Redirect URI** (`https://chattering.yourcompany.com/auth/sso/callback`) and make sure it matches the redirect URI you registered in your Identity Provider above.
3. Fill in the wizard fields:
   - **Tenant isolation:** Pick **Per-person walls (sandboxed non-admins)**.
   - **Default monthly limit ($ est.):** Optional starting monthly spend cap per person (you can add detailed daily, monthly, project, and group limits in Step 3).
   - **SSO button label:** What appears on the login button, such as `Acme SSO`.
   - **OIDC issuer URL**, **Client ID**, and **Client secret** (leave the secret blank only if your app uses PKCE, a public-client sign-in flow with no shared secret).
   - **Allowed email domains:** Accepts one or more comma-separated domains, such as `yourcompany.com` or `yourcompany.com, legacy.com` (handy if your team uses an older domain or acquired another company). **We strongly recommend setting this** so accounts outside your domains cannot sign in.
   - **Session lifetime (hours):** Default `12` (anywhere from `1` to `720`).
   - **Groups claim name:** Default `groups` (the field inside your provider's login token that lists a person's teams).
   - **Admin groups:** Comma-separated group names whose members should get Chattering's `admin` role, such as `chattering-admins, ops`.
   - **SSO provisioning mode** controls what happens when a new teammate signs in for the first time:
     - `workspace-only` *(default)* — Best for Docker Compose + Remote Hands setups and Cloud Project Environments where teammates do not need individual Linux login accounts on the Hub host.
     - `manual-link` — Adds the person to your roster with an amber `OS account needed` badge until an admin links their Linux account in **Settings → people**.
     - `os-account-helper` — Launches a root-vetted executable on the server (**OS provisioning helper path** or `CHATTERING_OS_PROVISION_HELPER`) directly via `execFile`—never through a shell—with a 15-second timeout. Chattering sends `{ action: "provision", userId, name, email, groups, sub, issuer }` on standard input and reads `{ ok: true, account, models }` on standard output.
   - Check **Auto-provision new teammates on first SSO sign-in**.
   - Keep **Sync OIDC groups claim into Chattering team groups on every sign-in** checked. That keeps GPU server access and team signal visibility in step with your company directory automatically.
   - If your provider supports **OIDC Back-Channel Logout** (RFC 8936—supported by Okta, Keycloak, Authentik, and Entra ID), check **Enable OIDC Back-Channel Logout endpoint** and register `https://chattering.yourcompany.com/auth/sso/backchannel-logout` in your provider. That lets your provider notify Chattering directly the instant someone is signed out or suspended, instead of waiting for their browser session to expire.
4. Click **Test SSO Discovery**. Chattering fetches `<issuer>/.well-known/openid-configuration` live (without using a stale cache) and checks the provider's public signing keys at `jwks_uri` (`RS256/384/512`, `PS256/384`, `ES256/384`, `EdDSA`) so it can verify future sign-in tokens mathematically.
5. Once discovery reports green (`✓ ... signing key(s)`), click **Save Team Configuration**.

Open a private browser window to `https://chattering.yourcompany.com` to test it. Your new login button (`Sign in with Acme SSO`) should appear right away.

---

## Step 3 — Company AI Gateway, Budgets, and Personal Tool Credentials

Chattering keeps two kinds of credentials completely separate: **company-paid AI keys** (managed by admins and never handed directly to workspaces) and **personal work tokens** like GitHub or Linear keys (owned strictly by each engineer and hidden even from Hub admins).

### Part A — Admin: Pooled Company Keys and Circuit Breakers

Open **Settings → company AI gateway**.

1. **Add your company's AI providers** under **Pooled company AI providers**:
   - Choose a **Provider type**: `Anthropic`, `OpenAI`, `Google Gemini API`, `Google Vertex AI`, `OpenRouter`, `AWS Bedrock (Compatible)`, `OpenAI-Compatible Endpoint` (LiteLLM, Azure OpenAI, vLLM, Groq, Ollama), or `Anthropic-Compatible Endpoint`.
     - *Google keys note:* For standard API keys, choose **Google Gemini API** (`google-gemini`) or **OpenRouter** (`openrouter`). The **Google Vertex AI** (`google-vertex`) entry expects a static Vertex Express API key or an authenticating gateway/proxy—it does **not** automatically refresh short-lived `gcloud` Application Default Credentials (ADC) or Workload Identity Federation (WIF) tokens.
   - Confirm the **Provider ID** (such as `anthropic` or `openai`), **Display label**, **Default model (optional)**, and **Upstream Base URL**.
   - Paste the **Company API Key**. Chattering encrypts it using AES-256-GCM (a standard tamper-detecting encryption method) and stores it in `DATA_DIR/ai-gateway/providers.enc.json` (mode `0600`). The vault is **write-only**—you can save or replace keys, never read a raw key back out.
   - Click **Test connection** to verify your key works before saving, then click **Save provider**.
   - On any saved row, you can verify again with **Test**, swap in a fresh key with **Edit / Rotate**, or delete it with **Remove**.

2. **Choose a billing mode and set spending caps** under **Billing mode & multi-dimensional budgets**:
   - **Default billing mode:**
     - `BYO personal subscriptions (off)` (`byo-own`) — The default on fresh installs; teammates bring their own (BYO) local harness logins untouched.
     - `Hybrid (company pool + personal BYO)` (`hybrid`) — Routes allowed providers through the company gateway while letting engineers keep their own personal Claude, ChatGPT, or Antigravity plans alongside it.
     - `Company pool only (all 5 harnesses)` (`company-pool`) — Sends all five agent harnesses (`pi`, `claude`, `codex`, `agy`, `muse`) through the Company AI Gateway and turns off personal BYO overrides wherever supported. *(Remember: **`pi` is bundled and ready on Day 1**; to also use **Claude Code** or **Codex** on a Linux Hub, run `sudo npm install -g @anthropic-ai/claude-code @openai/codex` and verify in **Settings → agents**.)*
   - Set **Company daily cap (USD)**, **Company monthly cap (USD)**, **Default person daily (USD)**, **Default person monthly (USD)**, **Default project daily (USD)**, and **Default project monthly (USD)**, then click **Save budgets & billing policy**.
   - You can also enforce *per-group, per-person, and per-project overrides* through `PUT /api/ai-gateway/budgets` (and edit individual monthly limits directly in **Settings → team**).

3. **Set runaway-loop protection** under **Mid-run circuit breakers**:
   - Keep **Enable live mid-run circuit breakers & runaway-loop protection** checked. Just like electrical breakers in a house, these trip *during* a turn if an agent gets stuck repeating a broken call or starts spending too fast.
   - The defaults are solid starting rails: **Soft warning (%)** `80`, **Max single-run USD** `15`, **Max calls per run** `120`, **Max calls / minute / run** `30`, **Identical errors cutoff** `5`, and **Identical requests / min** `8`.
   - Click **Save circuit breakers**.

> **How Chattering keeps raw company keys out of workspaces:** Whenever an agent starts a turn, the Hub creates a temporary, memory-only pass (`cgw_<48-char base64url>`, with 288 bits of randomness) tied strictly to `(userId, projectId, groups, runId, harness, allowedProviders)`. Only that `cgw_...` placeholder enters the agent's environment. Inside the Hub, a private loopback gateway swaps that placeholder for the real company key strictly in memory and streams live replies straight through with zero delay (over one-way Server-Sent Events, or SSE, and two-way WebSockets). Along the way, it logs token spend right away in `DATA_DIR/ai-gateway/spend.db`, cuts off runaway loops with HTTP `429` ("limit reached"), and deletes the pass the instant the run ends. Raw provider keys never touch a sandbox, worktree, container, log file, or HTTP response.

When non-admin teammates open **Settings → company AI gateway**, they see a clean read-only **Your budget standing** summary—their own daily and monthly bars, single-run cap, and available providers—never company keys or anyone else's spending.

### Part B — Every Teammate: Private Tool Credentials and Git Identity

Each engineer visits **Settings → my tool credentials** once:

1. Under **Git author identity**, enter your **Git user.name** and **Git user.email** and click **Save git identity**. Chattering passes `GIT_AUTHOR_*` and `GIT_COMMITTER_*` into your isolated runs so every commit and pull request shows your real name and email.
2. Under **Your personal work tokens**, add the tokens for the services you use:
   - `GitHub PAT / OAuth Token` (`GH_TOKEN`, `GITHUB_TOKEN`)
   - `GitLab Personal Access Token` (`GITLAB_TOKEN`, `GL_TOKEN`)
   - `Linear Personal API Key` (`LINEAR_API_KEY`)
   - `Jira Personal Token` (`JIRA_API_TOKEN`, plus email and base URL)
   - `MCP Bearer Token` (with a custom safe environment variable name such as `MCP_BEARER_NOTION`)
   - Click **Save personal credential**.

> **Hard privacy guarantee:** Each personal tool credential is encrypted with AES-256-GCM and cryptographically stamped to its exact owner (using Additional Authenticated Data: `chattering-ai-gateway:v1:person:<userId>:<toolKind>:<credId>`), so one person's locked secret can never be swapped into another person's account. The write-only `/api/tool-credentials` route is bound unconditionally to whoever is signed in—**even a Hub administrator** trying to inspect or request another teammate's credentials gets `403 PERSONAL_CREDENTIALS_PRIVATE`.

---

## Step 4 — Standardize Project Environments (Default Cloud Compute)

Instead of losing hours to "works on my laptop," you can check your project's build environment into git. Every teammate and every background automation then runs inside the exact same toolchain.

*(Running Cloud Project Environments directly on the Hub server requires **Path B** or **Path C**, which install rootless Podman and the Ubuntu 24.04 AppArmor `bwrap` profile automatically. If you chose **Path A** Docker Compose, skip ahead to Step 5 to run code on a paired Remote Hands server or laptop—or mount `/srv/repos:/srv/repos` in `docker-compose.yml` for lightweight local git/Pi work.)*

### 1. Bring Your First Private Repository Onto the Hub

Cloud Project Environments work from a real git folder on disk (we recommend `/srv/repos/<repo>`). Instead of putting a founder's personal SSH key on the server, create a dedicated **read-only GitHub Deploy Key** (or short-lived GitHub App token) so the Hub can clone and fetch cleanly while each engineer still pushes branches and PRs with their own personal `GH_TOKEN` and git identity from Step 3:

```bash
# 1. Create a shared repos folder on the Hub
sudo mkdir -p /srv/repos

# 2. Generate a dedicated read-only SSH deploy key for this repository
sudo ssh-keygen -t ed25519 -f /etc/chattering/deploy-key-acme-web -N "" -C "chattering-hub-acme-web"
sudo cat /etc/chattering/deploy-key-acme-web.pub
# -> Paste this key in GitHub: Repo -> Settings -> Deploy keys -> Add deploy key (read-only)

# 3. Clone cleanly using that deploy key
sudo GIT_SSH_COMMAND="ssh -i /etc/chattering/deploy-key-acme-web -o IdentitiesOnly=yes" \
  git clone git@github.com:your-org/acme-web.git /srv/repos/acme-web

# 4. On Path B / C, grant group + default ACL permissions so every teammate in
#    chattering-people can create isolated git worktrees safely
sudo git -C /srv/repos/acme-web config core.sharedRepository group
sudo chgrp -R chattering-people /srv/repos
sudo chmod -R g+rwX /srv/repos
sudo setfacl -R -m g:chattering-people:rwx -d -m g:chattering-people:rwx /srv/repos
```

Then open Chattering, click **+ New project**, and point it at `/srv/repos/acme-web`.

> **Workflows that need Docker-in-Docker (like `supabase start` or `docker compose up`):** Chattering intentionally refuses to mount `docker.sock` or `podman.sock` inside `.chattering/env.json`, because handing a sandbox access to the host's container socket breaks isolation. Split your workloads cleanly: use **Cloud Project Environments** on the Hub for fast everyday runs (unit tests, typechecks, linting, builds, and Python/Node tasks), and pair a **Remote Hands Devbox (`--mode server`, Step 5)** whenever a workflow needs full multi-container stacks such as `supabase start` or Testcontainers.

### 2. Add `.chattering/env.json` to Your Repository

Chattering looks for an environment recipe in your repository in this exact order:
1. `.chattering/env.json` *(Chattering's native JSON/JSONC format)*
2. `.devcontainer/devcontainer.json`
3. `.devcontainer.json`
4. `Dockerfile`
5. `flake.nix`
6. *(None found)* — an automatic clean `worktree-bwrap` fallback (using a separate git working folder inside **bubblewrap**, a lightweight Linux sandbox tool), so every repository works out of the box.

Drop a `.chattering/env.json` in your repository root (comments and trailing commas are fine):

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

**Built-in safety checks run automatically on every recipe:**
- **No secrets in git:** Putting real secret values inside `env` or `buildArgs` (or adding a key/value `secrets` map) fails validation immediately.
- **No host escape hatches:** Mounting arbitrary host folders (`bind` mounts), attaching `docker.sock` or `podman.sock`, sneaking up directories with `..`, and overriding reserved variables (`PATH`, `LD_PRELOAD`, `NODE_OPTIONS`, `CHATTERING_TOKEN`, and similar) are all rejected.
- **Tamper-evident admin approval:** Privileged settings (`privileged: true`, `networkMode: "host"`, `capabilities`) stay blocked until a Hub admin clicks **Approve for `#<shortHash>`** on the Environment card. That approval is tied to the recipe's SHA-256 fingerprint—a unique mathematical signature—so editing even one line of the recipe cancels the old approval automatically.
- **Hardened containers by default:** Containers strip all extra Linux privileges (`--cap-drop=ALL`), prevent privilege escalation (`--security-opt=no-new-privileges:true`), bind forwarded ports to `127.0.0.1` only, and turn off repository git hooks (`core.hooksPath=/dev/null`, `core.fsmonitor=false`, `core.sshCommand=/bin/false`, `protocol.ext.allow=never`).

### 3. Configure Write-Only Project Dev Secrets

1. Open your project's **Project Overview** page in Chattering and find the **environment** card.
2. Check the detected recipe pill (such as `.chattering/env.json`, `#<fingerprint>`) and runtime driver (`docker`, `podman`, or `worktree-bwrap`).
3. Expand **Project dev secrets** (writable by project owners and admins):
   - Enter `SECRET_NAME` (for example `STAGING_API_KEY`) and **Secret value (write-only)**, then click **Save secret**.
   - Values are stored encrypted in `DATA_DIR/project-envs/secrets.enc.json` (`0600`), never returned in plaintext over HTTP, scrubbed from workspace logs, and handed to containers through a short-lived `0600` `--env-file` that gets deleted right after startup—never passed on command-line `argv` (where other processes could peek at them) and never baked into images via `--build-arg`.

### 4. Launch, Auto-Sleep, Auto-Wake, and Teammate Forking

A **git worktree** is a separate working folder linked to the same repository, letting two teammates—or two delegated subagents—edit files on their own branches side by side without clashing.

- Click **+ Launch workspace** to spin up a fresh git worktree plus its container or `bwrap` sandbox, then click **Open chat** to start a conversation tied to it. The composer target chip shows **`⬡ Env ▾`**.
- Every workspace and every delegated subagent gets its own isolated branch and worktree.
- **Auto-sleep and auto-wake:** If no agent turn runs for `idleTimeoutMinutes` (30 minutes by default), Chattering stops the container (`sleeping`) to save server memory and CPU, while leaving your git worktree, branch, and uncommitted edits untouched on disk. Sending your next message wakes it back up automatically (`sleeping → waking → ready`). You can also click **Sleep**, **Wake**, **Logs**, or **Destroy** manually on the card at any time.
- **Non-destructive Teammate Fork:** Suppose Teammate B wants to take over Teammate A's half-finished branch—*including uncommitted and untracked edits*. Teammate B simply clicks **Fork** on Teammate A's workspace. Chattering captures the exact folder state using a temporary `GIT_INDEX_FILE` snapshot (`refs/chattering-envs/snapshots/<wsId>/<ts>`) without modifying Teammate A's checkout or staging area, and boots a brand-new isolated workspace for Teammate B at that exact spot.

---

## Step 5 — Plug In GPU Servers and Optional Laptop Bridges (Zero SSH)

Sometimes a job genuinely needs a shared team GPU server, a dedicated macOS or Linux build box, or a folder sitting on an engineer's own laptop. Chattering's **Remote Hands Bridge** connects those machines **outbound** to your Hub over an encrypted two-way WebSocket (`wss://<hub>/api/v2/remote-hands/ws`). Because the remote machine dials out to the Hub, you need **zero SSH keys and zero open inbound firewall ports**.

> Run `chattering node ...` if `chattering` is on your `PATH`, or `node /path/to/chattering/chattering-node.js ...` directly from a git checkout. For any address other than `localhost` or `127.0.0.1`, the CLI refuses unencrypted `http://` and `ws://` connections unless you explicitly pass `--insecure-ws` (never use `--insecure-ws` on an untrusted network).

### Part A — Shared Team GPU or Build Server (`--mode server`)

Run this on your GPU or build server. It works even if the machine sits inside a private office network or cloud VPC behind NAT (a private network where machines can reach out to the internet, even though outsiders cannot dial in), as long as outbound HTTPS is allowed:

```bash
chattering node pair https://chattering.yourcompany.com \
  --mode server \
  --name gpu-01 \
  --tags gpu,cuda,docker \
  --no-browser
```

The command prints an 8-character TV-style pairing code (valid for 10 minutes) along with a direct approval link (`#remote-node-pair=XXXX-XXXX`).

1. As a **Hub admin**, open **Settings → compute nodes** (or follow the printed link).
2. Enter the code and click **Inspect code** to check the machine's CPUs, RAM, GPUs, and installed agent harnesses.
3. Under **Ownership scope**, pick **Team — shared compute node (admin-managed)**.
4. To limit who can use this server—say, only your ML engineers—uncheck **Allow everyone on team (non-guests)** and type `ml-eng` into **Or restrict to groups (comma-separated)**.
5. Click **Approve & Enroll**.

The CLI receives its one-time `chn_<64-hex>` token, saves it privately to `~/.config/chattering/remote-node.json` (`0600`), and exits. Next, start the persistent background program (daemon), or wrap this command in a `systemd` service so it starts automatically on boot:

```bash
chattering node run
```

Members of `ml-eng` will now see **`● gpu-01`** inside the composer's execution target menu (**`◎ Hub ▾`** → **`gpu-01`**). If you remove someone from `ml-eng` in your Identity Provider, their access to `gpu-01` disappears immediately on their next sign-in or live group sync.

### Part B — Optional Employee Laptop Escape Hatch (`--mode laptop`)

If an engineer wants Chattering agents to work inside one specific folder on their own laptop:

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

Day-to-day laptop controls talk over a local owner-only control channel (a `0600` Unix socket on macOS/Linux or a Windows named pipe), so they work instantly even if the Hub or your Wi-Fi is unreachable:

```bash
chattering node status                      # Show config, connection & active runs
chattering node pause                       # Immediately block new remote runs (stays paired)
chattering node resume                      # Allow runs again
chattering node allow-dir ~/Projects/other  # Add another allowed folder (restart `run` to apply)
chattering node forget                      # Remove local credentials
```

*(Tip: If you already run Chattering's desktop hotkeys helper on your laptop, `node hotkeys-device.js ... --with-remote-hands` or `CHATTERING_LAPTOP_BRIDGE=1` can run both together in one companion process.)*

> **Ironclad laptop privacy and local safety rails:**
> 1. **Invisible to admins and teammates:** Personal laptop nodes belong strictly to `ownerUserId`. Hub admins and other team members receive `403 PERSONAL_NODE_FORBIDDEN` if they try to list, inspect, pause, edit, revoke, or run anything on your laptop.
> 2. **Fail-closed folder allowlist:** Starting `--mode laptop` without at least one `--allow-dir` blocks every path operation by default. The laptop itself also rejects shortcut links (`symlinks`), broken links, parent-folder tricks (`..`), and outer `.git` folders outside `--allow-dir`.
> 3. **Client-side access ceiling:** `--max-access look` (read-only) or `--max-access ask` (the default—requiring your approval before writes) is enforced right on the laptop before a request ever reaches the local worker, even if the Hub were misconfigured or compromised.
> 4. **Clean lid-close handling:** Heartbeat pings run every `20s`, and a `50s` silence timeout fails active runs cleanly instead of leaving them stuck when a laptop sleeps. When you open the lid again, the bridge reconnects automatically with jittered backoff (slightly randomized wait times so waking laptops do not all hit the Hub at the same millisecond).

---

## Step 6 — Connect Company Slack, GitHub, Email, and Safe Team Automations

Open **Automations** in the left space bar (shortcut `Shift+Y`, URL hash `#systems`).

### Understand the Two-Lane Privacy Wall First

At the top of **Automations**, a lane bar separates two completely different databases and permission worlds:

| Lane Pill | Where It Lives | Who Can See It | What Belongs Here |
|---|---|---|---|
| **`Personal · Private`** | Each person's own `~/notes/chattering/signals/signals.sqlite` (under their OS account) | **Strictly that person alone** — never enters team memory | Personal Gmail or IMAP, personal Slack DMs, Android or desktop notifications, personal meetings |
| **`Team · Shared`** | Hub-owned `DATA_DIR/team-signals/signals.sqlite` (`0600`) | Signed-in team members, filtered by their **group** and **project** permissions (guests and walled accounts are always denied) | Official company Slack channels, GitHub org repos, shared Google Workspace or M365 inboxes, Linear, Jira |

**Hard privacy guarantees:** Personal signals never spill into the team database. The company Slack connector asks only for `public_channel,private_channel` and hard-blocks direct messages (`im`, `mpim`, or `D*` channel IDs, regardless of letter case) on both scheduled polling and live webhooks.

### Connect Official Company Sources

Switch to **`Team · Shared`** and open the **`Company Connectors`** subtab. Admins configure connectors here; non-admin teammates see a read-only summary with masked tokens.

A **webhook** is a real-time push message that Slack, GitHub, or Linear sends to your Hub the second an event happens. To stop strangers from forging fake events, Chattering checks a shared-secret cryptographic seal (**HMAC-SHA256**) on the exact raw bytes it received, along with a 5-minute timestamp window (**replay guard**) so old messages cannot be re-sent.

1. **Slack App (`+ Slack App`):**
   - Create a Slack App in your workspace with Bot Token Scopes `channels:read`, `groups:read`, `channels:history`, `groups:history`, and `chat:write` (if you want Chattering to post approval prompts or digests).
   - Enter **Bot OAuth Token (`xoxb-…`)**, **Signing Secret (Events API HMAC)**, optional **Channel IDs**, **Default Project**, **Allowed Groups** (leave blank for all company members), and optional **Channel / Repo → Project Map** lines such as `#customer-bugs=web-app`.
   - Click **Test Connection**, then **Save (AES-256-GCM Vault)**.
   - On the saved Slack card, click **Copy** next to its signed webhook URL (`https://chattering.yourcompany.com/api/webhooks/slack/<connectorId>`), paste it into Slack **Event Subscriptions → Request URL**, and subscribe to `message.channels`, `message.groups`, and `app_mention`. Chattering verifies `X-Slack-Signature` (`v0=` HMAC-SHA256) and `X-Slack-Request-Timestamp` (±5 min replay guard) on raw bytes before replying to Slack's `url_verification` check.
   - **Important first step:** Click **Sync Now** once on the Slack connector card right after saving. Slack's Events API sends internal channel IDs (`C01234567`) instead of human names like `#channel-name`; that first sync fills `cursor.channelNames` so your `#channel-name` project maps and automation filters match incoming webhooks immediately.

2. **GitHub App / Org (`+ GitHub App / Org`):**
   - Enter your **GitHub App / Org Token**, a random **Webhook Secret (`X-Hub-Signature-256`)**, **Organization**, and **Repositories** (comma-separated `owner/repo`).
   - Click **Test Connection** → **Save (AES-256-GCM Vault)**.
   - Copy the card's webhook URL (`https://chattering.yourcompany.com/api/webhooks/github/<connectorId>`) into GitHub Org or Repo **Settings → Webhooks** (Content type `application/json`, Secret matching your webhook secret; events: Issues, Issue comments, Pull requests, Workflow runs).

3. **Google Workspace (`+ Google Workspace`) and Microsoft 365 (`+ Microsoft 365`):**
   - **Google Workspace:** Connects shared inboxes (`support@yourcompany.com`), shared calendars, and Drive over official Google APIs. Right now, the connector expects a pre-minted **OAuth Refresh Token** together with your **OAuth Client ID** and **OAuth Client Secret** (plus **Shared Mailbox Email** and optional **Shared Calendar IDs**). When minting that refresh token in Google Cloud, grant only the read-only scopes you need: `gmail.readonly`, `calendar.readonly`, and `drive.readonly` (or `drive.metadata.readonly` for metadata-only Drive change feeds).
   - **Microsoft 365:** Connects shared mailboxes over official Microsoft Graph polling (**Tenant ID**, **Shared Mailbox**, **App Client ID**, **App Client Secret**). Incoming emails from both providers are deduplicated by their standard email `Message-ID` header across sources. Click **Test Connection** → **Save (AES-256-GCM Vault)** → **Sync Now**.

4. **Linear (`+ Linear`) and Jira (`+ Jira`):**
   - **Linear:** Enter **Linear API Key** (`lin_api_…`), **Webhook Secret (`Linear-Signature`)**, and **Team Keys** (such as `ENG, SUP`). Copy `/api/webhooks/linear/<connectorId>` into Linear Settings → Webhooks (verified with `Linear-Signature` plus a 5-minute replay guard, alongside GraphQL polling).
   - **Jira:** Enter **Jira Base URL** (`https://company.atlassian.net`), **Jira Account Email**, and **Jira API Token**. Chattering polls Jira via `/rest/api/3/search/jql`.

Inside the **`Team Feed`** subtab, events from webhooks and polls go through **canonical deduplication**—meaning if the same message arrives twice or gets an updated `updated_at` timestamp, it appears once instead of flooding the feed. Admins can also click **Deduplicate** at any time to clean up older repeats, or expand any item and click **Automate in Cloud Env →**.

### Create a Safe Team Automation

Open the **`Team Automations`** subtab and click **+ New Team Automation**:

1. Enter a **Name** (for example `Triage #customer-bugs`), pick a **Project**, and write clear **Instructions**.
2. Choose clear, rule-based triggers: **Trigger Sources** (such as `slack, github`), **Channels / Repos Filter** (such as `#customer-bugs, acme/api`), and optional **Contains Keywords** (such as `CI failed, crash`).
3. Leave **Execution Environment** on **Standardized Cloud Project Env (Recommended)**. Team automations never run on an engineer's sleeping laptop, and raw host shell `check` triggers are forbidden on team automations.
4. Set **Access Mode** to **Human Approval (ask)**—or **Read-only (look)** if the automation only summarizes information.
   - **Built-in defense against prompt injection:** Text arriving from outside your team (like a stranger's GitHub issue or customer email) might try to sneak fake instructions to an AI agent. Chattering wraps every external signal inside `<untrusted_signal>` fences and neutralizes any fake closing tags hidden in the text. Even if an automation is set to **Full**, any external trigger is **automatically clamped down to `ask`** unless a Hub admin expands **Admin Override (External Full Access)**, checks **Allow unchecked full access on external signals (audited)**, and records a justification of at least 8 characters. That override is logged permanently in the audit log and automatically revoked if a non-admin later edits the prompt or triggers.
5. Set **Slack Approval / Digest Channel** (such as `#eng-alerts`), **Slack Connector**, and **Approver Groups** (such as `oncall, engineering`).
6. Click **Save & Enable** (or **Save Paused**).

Whenever a clamped automation wants to make a change—or emits `APPROVAL_NEEDED: <action>`—Chattering posts a Slack message linking straight to **Automations → Team · Shared → Team Automations**. An authorized approver clicks **Approve** or **Deny** inside Chattering, and Chattering threads that decision back onto the original Slack message.

---

## Step 7 — Voice, Meetings, and Semantic Search (Day-1 Cloud to Day-30 Own GPU)

Chattering includes four optional helper AI services:
- **Speech-to-Text** turns spoken audio into written words.
- **Speaker Diarization** identifies *who* spoke *when* during a recording.
- **Text-to-Speech (Read Aloud)** reads messages and notes out loud.
- **Semantic Search** finds conversations, notes, and meetings by *meaning* rather than exact keyword matches.

All four work on **Day 1 with zero GPUs** using ordinary cloud APIs, and can switch over to your own NVIDIA GPU server on Day 30 with a single command.

### Day 1 — Zero GPUs (Cloud APIs)

Open **Settings → AI services**. Each of the four cards has mode tabs: **`Off`**, **`Cloud API`** (labeled **`Provider-Native`** on Speaker Diarization), and **`Self-Hosted GPU`**.

| Service Card | Day-1 Cloud Options | How It Works |
|---|---|---|
| **Speech-to-Text** | `OpenAI Audio` (`gpt-4o-mini-transcribe`), `Deepgram` (`nova-3`), `OpenAI-Compatible Endpoint` (Groq, faster-whisper-server) | Uses your saved encrypted key or `OPENAI_API_KEY` / `DEEPGRAM_API_KEY` from `.env` |
| **Speaker Diarization** | `Off (Dual-Track Me / Remote)` or `Provider-Native Diarization` | Dual-track recording already separates your mic (`Me`) from call audio (`Remote`); `Provider-Native` reuses Deepgram or OpenAI speaker labels without transcribing twice |
| **Text-to-Speech (Read Aloud)** | `OpenAI Speech` (`gpt-4o-mini-tts`), `ElevenLabs` (`eleven_flash_v2_5`), `OpenAI-Compatible Endpoint` | Uses your saved encrypted key or `OPENAI_API_KEY` / `ELEVENLABS_API_KEY` from `.env` |
| **Semantic Search** | `OpenAI Embeddings + Local Vectors` (`text-embedding-3-small`), `OpenAI-Compatible Embeddings` (Voyage, Jina, OpenRouter, Ollama) | Turns text into compact numeric meaning-vectors (L2-normalized Float32) in local SQLite (`CACHE_DIR/semantic-vectors.db`), blended with SQLite's built-in keyword search (FTS5) |

On each card you want to use, pick **`Cloud API`**, select a provider, paste your API key (or rely on the key in `.env`), click **Test** to check live connectivity and latency, and click **Save**. Leaving any card **`Off`** hides its buttons cleanly without errors.

### Day 30 — Cut Over to Your Own NVIDIA GPU Box

When you are ready to run voice and search on your own hardware, all four local GPU services together use about **3.1 GB of graphics memory (VRAM) at rest and roughly 5.6 GB at peak**—fitting easily on one 8–12 GB NVIDIA GPU such as an RTX 3060, 4060, 4070, or L4:

- `parakeet-stt` on `:8078` (Parakeet TDT 0.6B v3, ~1.4 GB VRAM)
- `speaker-diarization` on `:8079` (TitaNet-large + lazy Sortformer v2.1, ~0.35 GB idle)
- `kokoro-tts` on `:8880` (Kokoro-82M, ~0.4 GB VRAM)
- `colbert-semantic` on `:8090` (GTE-ModernColBERT-v1, ~0.9 GB VRAM)

On a Linux GPU server with NVIDIA drivers and the NVIDIA Container Toolkit installed:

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

You can also run only the services you want (for example `docker compose --profile speech --profile speaker up -d --build`) or pin individual services to a second GPU using `GPU_SPEECH_ID=1`, `GPU_SPEAKER_ID=1`, `GPU_TTS_ID=1`, and `GPU_SEMANTIC_ID=1` in `.env`. Switching **Semantic Search** to `local-colbert` resets the sync ledger automatically and re-indexes your conversations, notes, and meetings cleanly into ColBERT.

### Cross-Platform Bot-Free Meeting Capture

Teammates record meetings locally on their own computer—no awkward third-party bot ever joins your Zoom, Meet, Teams, or Slack call. Dual-track capture records your microphone on one track (`Me`) and the audio coming out of your speakers on a second track (`Remote`) via a local audio loopback:

- **Linux (`pipewire`):** Native dual-track capture using `pw-cat` (microphone + sink monitor) with automatic call detection.
- **macOS (`macos-coreaudio`):** Uses a macOS 14.2+ CoreAudio Process Tap / ScreenCaptureKit helper (`audiotee` or `CHATTERING_MACOS_AUDIO_HELPER`, which needs **Screen & System Audio Recording** permission), or `ffmpeg` + `brew install blackhole-2ch` with a Multi-Output Device. If no system loopback is configured, it falls back cleanly to microphone-only capture.
- **Windows (`windows-wasapi`):** Uses `chattering-wasapi-audio.exe` (`CHATTERING_WIN_AUDIO_HELPER`), or `ffmpeg` WASAPI loopback (`-f wasapi -loopback 1`), or DirectShow paired with Stereo Mix or VB-Audio Virtual Cable.

On any teammate's laptop, one command checks both local audio capture and Hub AI service readiness:

```bash
chattering meetings doctor
# (or from a desktop hotkeys install: node hotkeys-device.js meeting doctor)
```

If a permission, helper binary, or virtual audio device is missing, the command prints exact step-by-step fix instructions for that operating system.

---

## Step 8 — Day-2 Operations: Offboarding, Audit Logs, Backups, and Upgrades

### 1. One-Click Instant Offboarding

Open **Settings → team** and locate the person under **Team roster & instant offboarding**:

- If someone loses a laptop and you only want to sign them out *without* disabling their account, click **Revoke sessions**.
- When someone leaves the company, click **Offboard…**, type a **Reason (recorded in audit log)**, decide whether to check **Also permanently destroy their cloud project-env workspaces**, and click **Offboard member now**.

**Everything happens together in one coordinated sweep:**
1. The account is marked `disabled: true`, every `session` and `invite` credential plus any open invites they created are revoked, and `users.json` is saved to disk **first** so no new HTTP or WebSocket request can slip through.
2. All live `/api/events` SSE streams, Yjs collaborative document-editing WebSockets (`4003`), and `/api/v2/ws` sockets close immediately.
3. All running Classic and v2 agent turns, delegations, goals, compute graphs, sandboxes, and live terminals abort, and their `account-host.js` worker process is forgotten.
4. Any personal Remote Hands laptop bridges disconnect and are revoked (`4003 REVOKED`).
5. Every live Company AI Gateway `cgw_...` pass is revoked immediately and its upstream WebSocket tunnels are closed.
6. All paired hotkeys helpers, browser extensions, Anywhere phones, push subscriptions, and sync peers for that person are revoked.
7. Their Cloud Project Environment workspaces switch to `sleeping` by default—stopping compute immediately while preserving uncommitted git worktrees so teammates can **Fork** and finish their work. Checking the destroy box deletes those workspaces permanently instead.
8. A permanent `user.offboarded` audit receipt (with its `auditId` and per-subsystem counts) is written to the audit log and shown right above the roster.

> **Good to know:** The Hub owner account is protected (`Owner (protected)`), and admins cannot accidentally offboard themselves. Clicking **Sweep / Destroy…** on someone who is already disabled is safe to repeat (idempotent). If you also want to erase their encrypted personal tool-credentials vault (`tool-creds.enc.json`), use the purge option in the offboarding dialog or call `POST /api/team/offboard` with `{ "userId": "<id>", "purgeToolCredentials": true }`.

### 2. Search and Export the Team Audit Log

Scroll down to **Team audit log** in **Settings → team**. Records live in `DATA_DIR/audit-log.jsonl` (mode `0600`), an **append-only** log where new entries are only added at the end:

- **Automatic secret scrubbing:** Before any line hits disk, Chattering strips recognizable API tokens (`cgw_`, `chn_`, `chk_`, `chwh_`, `sk-`, `ghp_`, `github_pat_`, `xox*`, `lin_api_`, `glpat-`, `AIza`, `AKIA`), PEM private key blocks, and passwords inside URLs.
- **Fast filtering:** Search by free text (**actor, target, action, IP**), filter by category prefix (`sso.`, `user.`, `team.`, `remote_node.`, `project_env.`, `ai_services.`, `ai_gateway.`, `team_system.`, `auth.`), and narrow by outcome (**Success only** or **Failures only**), then click **Filter**.
- **Safe exports:** Click **Download JSON** or **Download CSV** (`/api/team/audit/export?format=json|csv`). CSV exports follow RFC-4180 and neutralize cells starting with `=`, `+`, `-`, or `@` so opening them in Excel or Google Sheets cannot trigger spreadsheet formula injection.

### 3. Automated Online SQLite Backups and Verified Restore

Never back up a live SQLite WAL database using plain `tar` or `cp`—copying files mid-write can produce a corrupted database. Use `deploy/server/backup-restore.sh` instead.

While the Hub keeps serving your team, the script snapshots every `.db` and `.sqlite` file safely (`sqlite3 .backup` or `node:sqlite VACUUM INTO`) and runs `PRAGMA integrity_check` to verify that every table and index reports `"ok"`. It writes `backup-manifest.json` and `SHA256SUMS`, skips rebuildable `cache/` and `runtime/` folders, and updates `DATA_DIR/last-backup.json` so **Settings → team** displays your latest backup status. When you verify or restore an archive, it also rejects malicious paths and symlinks (**Tar-Slip**).

**Create and verify an online backup while the Hub stays live:**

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

**On Path A (Docker Compose with the default `chattering_state` named volume):** Run `backup-restore.sh` inside the running `chattering` container so it reads `/var/lib/chattering` directly, verifies the archive, and streams it cleanly into `./backups/` on your host:

```bash
# Take a verified online backup straight from the running Docker container to ./backups/
mkdir -p ./backups
TS="$(date -u +%Y%m%dT%H%M%SZ)"
docker compose -f deploy/server/docker-compose.yml exec -T chattering bash -c \
  'umask 0077 && f="/tmp/chattering-backup-'"$TS"'.tar.gz" && trap "rm -f $f" EXIT && bash /opt/chattering/deploy/server/backup-restore.sh backup --hub-dir /var/lib/chattering --out "$f" >&2 && bash /opt/chattering/deploy/server/backup-restore.sh verify "$f" >&2 && cat "$f"' \
  > "./backups/chattering-backup-${TS}.tar.gz"
chmod 0600 "./backups/chattering-backup-${TS}.tar.gz"

# Restore cleanly into the Docker named volume (stops chattering first; keeps .pre-restore-*)
docker compose -f deploy/server/docker-compose.yml stop chattering
docker compose -f deploy/server/docker-compose.yml run --rm --no-deps -T --entrypoint bash chattering -c \
  'umask 0077 && f="/tmp/restore.tar.gz" && trap "rm -f $f" EXIT && cat > "$f" && bash /opt/chattering/deploy/server/backup-restore.sh verify "$f" && bash /opt/chattering/deploy/server/backup-restore.sh restore "$f" --hub-dir /var/lib/chattering --force' \
  < "./backups/chattering-backup-${TS}.tar.gz"
docker compose -f deploy/server/docker-compose.yml start chattering
curl -fsS http://127.0.0.1:7433/health && curl -fsS http://127.0.0.1:7433/ready
```

*(If you switched `docker-compose.yml` to a host bind mount such as `./data:/var/lib/chattering`, you can pass `--hub-dir deploy/server/data` to `backup-restore.sh` directly on the host instead.)*

**Restore cleanly on Path B / C** (the script automatically moves the existing directory aside into `.pre-restore-<timestamp>` first, so nothing is lost if you change your mind):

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

Upgrading a live workspace should never cut off someone's agent mid-edit. `deploy/server/upgrade.sh` walks through five careful, reversible steps:

1. Checks `/health` and `/ready` before touching anything.
2. Takes and verifies a fresh online backup via `backup-restore.sh` (`backup` + `verify`).
3. **Drains active work:** Polls `GET /ready` until `activeRuns == 0` (waiting up to `--wait-idle` seconds, `120` by default) and refuses to interrupt running agents unless you explicitly pass `--force`.
4. Applies the update: pulls the latest clean commit (`git pull --ff-only`), installs locked dependencies (`npm ci --prefix runtime --omit=dev`), and runs `systemctl restart chattering` on systemd—or pulls (`git pull --ff-only`), rebuilds (`docker compose build chattering`), and restarts (`up -d chattering`) on Docker.
5. Confirms `/health` (`200`), `/ready` (`200`, `ready: true`), and `scripts/hub-status.js`. If any post-upgrade check fails, it prints exact copy-pasteable rollback commands pointing to your previous commit and verified backup archive.

```bash
# Always preview first (bare-metal / VM systemd)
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

# Docker Compose preview & upgrade (automatically backs up the named volume from
# inside the running `chattering` container to ./backups, or reads a host bind mount if present)
bash deploy/server/upgrade.sh \
  --mode docker \
  --compose-dir deploy/server \
  --backup-dir ./backups \
  --dry-run

bash deploy/server/upgrade.sh \
  --mode docker \
  --compose-dir deploy/server \
  --backup-dir ./backups \
  --wait-idle 300
```

---

## Security Prerequisites and Honest Trade-Offs

Before inviting your whole company onto a production Hub, walk through this checklist. Every item comes straight from Chattering's adversarial security audit ([`design/127`](../design/127-startup-security-audit.md)) and our 25-user load-testing report ([`design/128`](../design/128-startup-hardening-and-readiness.md)).

### Mandatory Production Prerequisites

- **HTTPS/WSS and host pinning:** Always handle HTTPS at Caddy (or your own front-door reverse proxy), set `CHATTERING_PUBLIC_URL=https://<fqdn>` and `CHATTERING_ALLOWED_HOSTS=<fqdn>`, lock OIDC to your company's `allowedDomains`, turn on `backchannelLogout: true`, and never run Remote Hands with `--insecure-ws` over an untrusted network.
- **Keep vault keys separate from backups, and encrypt off-host archives:** Supply all four 64-hex vault master keys (`CHATTERING_ENV_VAULT_KEY`, `CHATTERING_SECRETS_KEY`, `CHATTERING_AI_GATEWAY_KEY`, `CHATTERING_CONNECTORS_KEY`) via `/etc/chattering/env`, Docker `.env`, systemd `LoadCredential=`, or a key-management service (KMS)—and back those keys up **separately** from your `HUB_DIR` backup tarballs. Encrypt backup archives (using `age`, GPG, or KMS) before uploading them to S3, GCS, or Backblaze B2.
- **Guard cloud VM metadata (IMDS):** Cloud virtual machines expose an internal address (`169.254.169.254` on AWS/Hetzner or `metadata.google.internal` on GCP) called the Instance Metadata Service (IMDS) that hands out temporary cloud credentials for that machine. Chattering's outbound HTTP clients block `169.254.0.0/16`, `metadata.google.internal`, `fd00:ec2::254`, `100.100.100.200`, and `3xx` redirects, while intentionally allowing private office/VPN networks (RFC 1918 and Tailscale) so you can reach your own GPU server or internal Identity Provider. Keep `admin` and `owner` roles limited to trusted infrastructure operators, and enforce **IMDSv2 (hop limit = 1)** or block outbound access to `169.254.169.254` for the `chattering` service user at the host firewall.
- **Add rate limiting at the edge:** Chattering includes built-in rate limiters that slow down bursts on unauthenticated `BEFORE_SIGN_IN` routes (`/api/v2/remote-hands/pair*`, `/api/webhooks/*`, `/auth/sso/backchannel-logout`), but those counters live in memory and reset whenever the server restarts. For an internet-facing Hub, add reverse-proxy or Cloudflare rate limiting in front.
- **Respect the container kernel boundary:** Cloud Project Environments harden every container (`--cap-drop=ALL`, `no-new-privileges:true`, non-root user ID, CPU/RAM/PID limits), yet containers still share the host's Linux kernel, and `Dockerfile` or `setupCommands` execute commands defined inside the repository. On shared hubs, prefer **rootless Podman** (containers that never run as `root` on the host) or a dedicated compute VM over rootful Docker, and treat untrusted third-party repositories cautiously.

### Honest Architectural Trade-Offs

- **Single-Hub scale sweet spot (3–50 people):** We engineered Chattering as a fast, zero-external-database Node.js + SQLite WAL server. We tested 25 active users hitting one Hub at the same time—25 live SSE streams, 926 HTTP requests, concurrent AI Gateway spend writes, bursts of signed Slack webhooks, encrypted Tool Vault writes, and real v2 agent turns. That run finished with **0% errors** and **zero `SQLITE_BUSY` lock errors**; 95% of HTTP requests wrapped up in **~89–110 ms** (p95), memory stayed at **~230–315 MB** (RSS), and graceful shutdown drained in **546 ms**. Once a company grows past roughly 50 heavy concurrent users, deploy separate Hubs per team or division rather than trying to cluster SQLite.
- **Single-request AI spend backstop:** Chattering reserves estimated spend before each request starts and lines up requests one at a time when you are near a cap, stopping parallel bursts from blowing past your budget. Even so, an AI provider only reports the final token count after an already-accepted request finishes streaming. Always set hard monthly billing caps directly at Anthropic, OpenAI, and Google as a second safety net.
- **Loopback-only AI Gateway and Remote Hands:** The Company AI Gateway listens strictly on `127.0.0.1` inside the Hub. Local runs and Cloud Project Environments talk to it directly, whereas `remote-node` runs skip injecting an unreachable loopback address (and still never receive raw company keys).
- **Cold startup after restarts and short status caches:** The very first agent turn after a Hub restart takes about 6–8 seconds while Chattering checks which agent CLIs are installed; concurrent turns share that single check ("single-flight") so they never trigger a storm, and every turn afterward uses the cached catalog. Status endpoints (`/api/team/backup-info`, `/api/team/setup-status`, `/api/project-envs`) cache metadata for 10–30 seconds—click **Refresh** or **Refresh checks** (or append `?refresh=1`) when you want an immediate re-check right after a disk change.
- **Cloud vs. self-hosted trade-offs for voice and meetings:** Cloud `provider-native` diarization separates speakers cleanly *within* a single call, but recognizing the same voice *across* different meetings ("Sarah from last Tuesday's call") requires self-hosted `local-speaker` (TitaNet-large 192-number voice prints, or embeddings). Likewise, cloud REST speech-to-text (`openai`) transcribes cleanly once you stop recording rather than showing live word-by-word captions while you speak—use `local-parakeet` if you want live WebSocket dictation previews.

---

## Appendix — Try the Whole Stack Locally in 5 Minutes

Want to click through every Startup & Teams screen, pair a local Remote Hands laptop bridge, inspect the Company AI Gateway, and test online backups **right now** without touching any real Chattering installation?

This command starts a completely isolated sandbox Hub on port `7488`. It uses its own temp folder, an empty `HOME`, disabled sync and file watchers, and its own install-specific browser cookie—so it will not even sign you out of a real Chattering server running on port `7433`:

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

In a second terminal, check health and print a one-click browser link already signed in as the Hub owner:

```bash
SANDBOX=/tmp/chattering-startup-sandbox
curl -fsS http://127.0.0.1:7488/health && echo ""
curl -fsS http://127.0.0.1:7488/ready && echo ""
TOKEN="$(cat "$SANDBOX/hub/cache/lan-token")"
echo "Open in browser: http://127.0.0.1:7488/?token=$TOKEN"
```

### 5-Minute Live Rehearsal Checklist

1. **Settings → team:** Check the 6-item **Deployment & readiness checklist**, explore the **Team setup wizard** (`OIDC Redirect URI`, `Test SSO Discovery`, provisioning modes), and look at the **Team audit log** (`Download JSON` / `Download CSV`).
2. **Settings → company AI gateway:** Add a test provider (or a real key), click **Test connection**, and try out **Billing mode & multi-dimensional budgets** (`hybrid` or `company-pool`) along with **Mid-run circuit breakers**.
3. **Settings → my tool credentials:** Save your **Git author identity** and a personal work token, and verify that only a masked hint comes back.
4. **Settings → AI services:** Switch **Speech-to-Text**, **Speaker Diarization**, **Text-to-Speech (Read Aloud)**, and **Semantic Search** between **Off**, **Cloud API**, and **Self-Hosted GPU**.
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
   Approve the code in **Settings → compute nodes**, then connect:
   ```bash
   node chattering-node.js run \
     --config "$SANDBOX/remote-node.json" \
     --socket "$SANDBOX/remote-node.sock"
   ```
   Run `node chattering-node.js pause --socket "$SANDBOX/remote-node.sock"` in another shell and watch the status badge flip to **`❚❚ Paused`** live in the browser (then resume with `node chattering-node.js resume --socket "$SANDBOX/remote-node.sock"`).
6. **Automations (`Shift+Y`, `#systems`):** Switch between **`Personal · Private`** and **`Team · Shared`**, inspect **`Company Connectors`** (Slack, GitHub, Google Workspace, Microsoft 365, Linear, Jira), and explore **`Team Automations`** (`Standardized Cloud Project Env (Recommended)` + `External → Ask` badge).
7. **Backup & Upgrade Dry-Run:**
   ```bash
   bash deploy/server/backup-restore.sh backup --hub-dir "$SANDBOX/hub" --out "$SANDBOX/backups"
   bash deploy/server/backup-restore.sh verify "$SANDBOX/backups"/chattering-backup-*.tar.gz
   bash deploy/server/upgrade.sh --dry-run --hub-dir "$SANDBOX/hub" --url http://127.0.0.1:7488
   ```
   Click **Refresh checks** in **Settings → team** and watch **Backups & SQLite WAL health** turn green (`Ready`).
8. **Clean teardown:** Press `Ctrl+C` in Terminal 1 to watch graceful drain shut the Hub down cleanly, then remove the temp folder:
   ```bash
   rm -rf /tmp/chattering-startup-sandbox
   ```
