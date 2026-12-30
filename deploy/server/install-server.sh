#!/usr/bin/env bash
# install-server.sh — Idempotent Linux bare-metal / VM production installer for
# Chattering Team Hub in Unprivileged Hub mode (design/120, design/124).
#
# Sets up:
#   - Dedicated `chattering` system user (UID < 1000, non-login) & `chattering-people` group
#   - Rootless Podman (`podman`, `uidmap`, `slirp4netns`, `fuse-overlayfs`) + Ubuntu 24.04
#     AppArmor userns profile (`/etc/apparmor.d/bwrap`) for Cloud Project Envs
#   - /var/lib/chattering/{config,data,cache,notes,people,runtime} with design/120 modes & ACLs
#   - Root-owned /usr/local/bin/chattering-as (0755) + visudo-validated /etc/sudoers.d/chattering
#   - /etc/chattering/env (0640 root:chattering) with generated vault/secrets master keys
#     and CHATTERING_DRAIN_GRACE_MS=3000
#   - Hardened /etc/systemd/system/chattering.service with CHATTERING_UNPRIVILEGED_HUB=1
#   - Optional Caddy automatic HTTPS reverse proxy (/etc/caddy/Caddyfile)
#   - Optional global Claude Code & Codex CLIs (--with-agent-clis; `pi` is bundled by default)
#   - Live /health check + `node scripts/hub-status.js` readiness verification
#
# Usage:
#   sudo bash deploy/server/install-server.sh --domain chattering.example.com --with-caddy
#   sudo bash deploy/server/install-server.sh --help

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

APP_DIR="/opt/chattering"
HUB_DIR="/var/lib/chattering"
ENV_FILE="/etc/chattering/env"
SERVICE_USER="chattering"
SERVICE_GROUP="chattering"
PEOPLE_GROUP="chattering-people"
MEDIATOR_DST="/usr/local/bin/chattering-as"
SUDOERS_DST="/etc/sudoers.d/chattering"
SERVICE_UNIT="/etc/systemd/system/chattering.service"
PORT="7433"
PREVIEW_PORT="7435"
DOMAIN=""
CADDY_EMAIL=""
WITH_CADDY="0"
WITH_AGENT_CLIS="0"
NO_START="0"
SKIP_NODE_INSTALL="0"
DRY_RUN="0"

log()  { printf '[chattering-install] %s\n' "$*"; }
warn() { printf '[chattering-install] WARN: %s\n' "$*" >&2; }
die()  { printf '[chattering-install] ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: sudo bash deploy/server/install-server.sh [options]

Options:
  --app-dir DIR          Installation directory for Chattering source (default: /opt/chattering)
  --hub-dir DIR          Hub state directory (default: /var/lib/chattering)
  --domain FQDN          Public domain name (sets CHATTERING_PUBLIC_URL=https://FQDN)
  --email EMAIL          Email for Caddy Let's Encrypt certificate notifications
  --port PORT            Internal HTTP listen port (default: 7433)
  --with-caddy           Install and configure Caddy automatic HTTPS reverse proxy
  --no-caddy             Skip Caddy setup (default)
  --with-agent-clis      Also install optional global Claude Code and Codex CLIs via npm
  --no-start             Do not start systemd services after installation
  --skip-node-install    Do not attempt to install Node.js via package manager
  --dry-run              Print planned actions without modifying the host
  -h, --help             Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app-dir) APP_DIR="${2:?missing value for --app-dir}"; shift 2 ;;
    --hub-dir) HUB_DIR="${2:?missing value for --hub-dir}"; shift 2 ;;
    --domain) DOMAIN="${2:?missing value for --domain}"; shift 2 ;;
    --email) CADDY_EMAIL="${2:?missing value for --email}"; shift 2 ;;
    --port) PORT="${2:?missing value for --port}"; shift 2 ;;
    --with-caddy) WITH_CADDY="1"; shift ;;
    --no-caddy) WITH_CADDY="0"; shift ;;
    --with-agent-clis) WITH_AGENT_CLIS="1"; shift ;;
    --no-start) NO_START="1"; shift ;;
    --skip-node-install) SKIP_NODE_INSTALL="1"; shift ;;
    --dry-run) DRY_RUN="1"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "Unknown option: $1 (try --help)" ;;
  esac
done

# Validate operator-supplied CLI arguments before interpolating them into
# systemd units, /etc/chattering/env, or Caddyfile.
if [[ -n "$DOMAIN" ]] && ! [[ "$DOMAIN" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$ ]]; then
  die "Invalid --domain value: must be a valid FQDN without spaces or control characters."
fi
if [[ -n "$CADDY_EMAIL" ]] && ! [[ "$CADDY_EMAIL" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]]; then
  die "Invalid --email value."
fi
if ! [[ "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1024 || PORT > 65533 )); then
  die "Invalid --port value: must be an integer between 1024 and 65533."
fi

run_cmd() {
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '[dry-run] %q' "$1"
    shift
    for arg in "$@"; do printf ' %q' "$arg"; done
    printf '\n'
    return 0
  fi
  "$@"
}

node_version_ok() {
  local bin="$1"
  [[ -x "$bin" ]] || return 1
  local ver
  ver="$("$bin" -p 'process.versions.node' 2>/dev/null || true)"
  [[ -n "$ver" ]] || return 1
  local major minor
  major="${ver%%.*}"
  minor="${ver#*.}"; minor="${minor%%.*}"
  if (( major > 22 )) || (( major == 22 && minor >= 19 )); then
    return 0
  fi
  return 1
}

resolve_system_node() {
  local candidate
  for candidate in "${CHATTERING_NODE:-}" "$(command -v node 2>/dev/null || true)" /usr/bin/node /usr/local/bin/node /run/current-system/sw/bin/node; do
    [[ -n "$candidate" ]] || continue
    if node_version_ok "$candidate"; then
      local real
      real="$(readlink -f "$candidate" 2>/dev/null || printf '%s' "$candidate")"
      case "$real" in
        /home/*|/root/*)
          warn "Ignoring user-home Node binary $real (must be system-wide and world-executable)."
          continue
          ;;
      esac
      printf '%s\n' "$real"
      return 0
    fi
  done
  return 1
}

install_prereqs() {
  if [[ "$DRY_RUN" == "1" ]]; then
    log "[dry-run] Would ensure core packages: git curl ca-certificates acl sudo sqlite3 bubblewrap openssl"
    log "[dry-run] Would ensure rootless container packages (best-effort): podman uidmap slirp4netns fuse-overlayfs"
    return 0
  fi
  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y -qq git curl ca-certificates gnupg acl sudo sqlite3 bubblewrap openssl
    log "Installing rootless Podman packages for Cloud Project Envs (best-effort)..."
    if ! apt-get install -y -qq podman uidmap slirp4netns fuse-overlayfs; then
      warn "Could not install full rootless Podman suite (podman, uidmap, slirp4netns, fuse-overlayfs); trying podman alone..."
      apt-get install -y -qq podman || warn "podman package unavailable; Cloud Project Envs will fall back to worktree-bwrap unless Docker/Podman is installed manually."
    fi
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q git curl ca-certificates acl sudo sqlite bubblewrap openssl
    log "Installing rootless Podman packages for Cloud Project Envs (best-effort)..."
    if ! dnf install -y -q podman slirp4netns fuse-overlayfs shadow-utils; then
      warn "Could not install full rootless Podman suite; Cloud Project Envs will fall back to worktree-bwrap unless Docker/Podman is installed manually."
    fi
  else
    warn "Unrecognized package manager; assuming git, acl, sudo, sqlite3, bubblewrap, podman, and openssl are installed."
  fi
}

configure_bwrap_apparmor() {
  # Ubuntu 24.04 LTS enables kernel.apparmor_restrict_unprivileged_userns=1 by
  # default, which blocks bubblewrap (`bwrap --unshare-pid`) unless a targeted
  # AppArmor 4.0 profile grants `userns` to `/usr/bin/bwrap`.
  local profile_dst="/etc/apparmor.d/bwrap"
  if [[ "$DRY_RUN" == "1" ]]; then
    log "[dry-run] Would install minimal AppArmor userns profile at ${profile_dst} (when /etc/apparmor.d/abi/4.0 and apparmor_parser are present) and run apparmor_parser -r"
    return 0
  fi
  if [[ ! -d /etc/apparmor.d ]] || ! command -v apparmor_parser >/dev/null 2>&1; then
    return 0
  fi
  if [[ ! -f /etc/apparmor.d/abi/4.0 ]]; then
    log "AppArmor < 4.0 detected (/etc/apparmor.d/abi/4.0 absent); skipping Ubuntu 24.04 bwrap userns profile."
    return 0
  fi
  if [[ -f "${profile_dst}" ]] && ! grep -q 'Chattering install-server.sh' "${profile_dst}" 2>/dev/null; then
    log "Existing ${profile_dst} found; leaving admin/distro AppArmor profile untouched."
    apparmor_parser -r "${profile_dst}" 2>/dev/null || true
    return 0
  fi
  log "Installing minimal AppArmor userns profile for /usr/bin/bwrap at ${profile_dst}..."
  cat > "${profile_dst}" <<'EOF'
# Managed by Chattering install-server.sh — permits unprivileged userns for
# bubblewrap (`worktree-bwrap` Cloud Project Envs) on Ubuntu 24.04+ without
# disabling system-wide kernel.apparmor_restrict_unprivileged_userns.
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,

  include if exists <local/bwrap>
}
EOF
  chmod 0644 "${profile_dst}"
  if apparmor_parser -r "${profile_dst}" 2>/dev/null; then
    log "Loaded AppArmor profile ${profile_dst} cleanly."
  else
    warn "Wrote ${profile_dst}, but apparmor_parser -r could not load it (AppArmor kernel module may be inactive in this environment)."
  fi
}

install_agent_clis_if_needed() {
  [[ "$WITH_AGENT_CLIS" == "1" ]] || return 0
  local npm_bin=""
  local cand
  for cand in "$(dirname "${1:-/usr/bin/node}")/npm" /usr/bin/npm /usr/local/bin/npm "$(command -v npm 2>/dev/null || true)"; do
    [[ -n "$cand" && -x "$cand" ]] || continue
    npm_bin="$cand"
    break
  done
  [[ -n "$npm_bin" ]] || npm_bin="npm"
  if [[ "$DRY_RUN" == "1" ]]; then
    log "[dry-run] Would install optional global agent CLIs: ${npm_bin} install -g --no-audit --no-fund @anthropic-ai/claude-code @openai/codex"
    return 0
  fi
  log "Installing optional global agent CLIs (@anthropic-ai/claude-code, @openai/codex)..."
  if ! "${npm_bin}" install -g --no-audit --no-fund @anthropic-ai/claude-code @openai/codex; then
    warn "Optional agent CLI install failed; bundled 'pi' is still ready on Day 1. You can retry later with: sudo npm install -g @anthropic-ai/claude-code @openai/codex"
  fi
}

install_node_24() {
  if [[ "$SKIP_NODE_INSTALL" == "1" ]]; then
    die "System Node.js >= 22.19 not found and --skip-node-install was passed."
  fi
  if [[ "$DRY_RUN" == "1" ]]; then
    log "[dry-run] Would install Node.js 24.x LTS via NodeSource"
    return 0
  fi
  if command -v apt-get >/dev/null 2>&1; then
    log "Installing Node.js 24.x LTS from NodeSource..."
    curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
    apt-get install -y -qq nodejs
  elif command -v dnf >/dev/null 2>&1; then
    log "Installing Node.js 24.x LTS from NodeSource..."
    curl -fsSL https://rpm.nodesource.com/setup_24.x | bash -
    dnf install -y -q nodejs
  else
    die "Please install system Node.js >= 22.19 (outside /home/*) and re-run with --skip-node-install."
  fi
}

install_caddy_if_needed() {
  [[ "$WITH_CADDY" == "1" ]] || return 0
  [[ -n "$DOMAIN" ]] || die "--with-caddy requires --domain FQDN"

  if ! command -v caddy >/dev/null 2>&1; then
    if [[ "$DRY_RUN" == "1" ]]; then
      log "[dry-run] Would install Caddy reverse proxy"
    elif command -v apt-get >/dev/null 2>&1; then
      log "Installing Caddy..."
      apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https
      curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
      curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
      apt-get update -qq
      apt-get install -y -qq caddy
    else
      warn "Could not auto-install Caddy on this distro; please install Caddy manually and copy deploy/server/Caddyfile."
      return 0
    fi
  fi

  log "Writing /etc/caddy/Caddyfile for https://${DOMAIN}..."
  if [[ "$DRY_RUN" == "1" ]]; then
    log "[dry-run] Would write /etc/caddy/Caddyfile proxying ${DOMAIN} -> 127.0.0.1:${PORT}"
    return 0
  fi

  mkdir -p /etc/caddy
  cat > /etc/caddy/Caddyfile <<EOF
{
	email ${CADDY_EMAIL}
}

${DOMAIN} {
	encode zstd gzip

	header {
		Strict-Transport-Security "max-age=31536000; includeSubDomains"
		X-Content-Type-Options "nosniff"
		Referrer-Policy "no-referrer"
		-Server
	}

	reverse_proxy 127.0.0.1:${PORT} {
		flush_interval -1
		header_up Host {host}
		header_up X-Real-IP {remote_host}
		header_up X-Forwarded-For {remote_host}
		header_up X-Forwarded-Proto {scheme}
		transport http {
			dial_timeout 10s
			read_timeout 0
			write_timeout 0
			response_header_timeout 0
		}
	}
}
EOF
  if command -v caddy >/dev/null 2>&1; then
    caddy validate --config /etc/caddy/Caddyfile
  fi
}

main() {
  [[ "$(uname -s)" == "Linux" ]] || die "install-server.sh targets Linux hosts (design/120)."
  if [[ "$DRY_RUN" != "1" && "$(id -u)" -ne 0 ]]; then
    die "Please run as root (e.g. sudo bash deploy/server/install-server.sh ...)."
  fi

  log "Starting Chattering Unprivileged Hub installation (app=${APP_DIR}, hub=${HUB_DIR})"
  install_prereqs
  configure_bwrap_apparmor

  local node_bin=""
  if ! node_bin="$(resolve_system_node)"; then
    install_node_24
    if [[ "$DRY_RUN" == "1" ]]; then
      node_bin="/usr/bin/node"
    else
      node_bin="$(resolve_system_node)" || die "System Node.js >= 22.19 still not found after install."
    fi
  fi
  log "Using system Node.js: ${node_bin}"

  # 1. Create dedicated system user `chattering` (UID < 1000) & `chattering-people` group
  if ! getent group "${PEOPLE_GROUP}" >/dev/null 2>&1; then
    log "Creating group ${PEOPLE_GROUP}..."
    run_cmd groupadd --system "${PEOPLE_GROUP}"
  fi
  if ! getent group "${SERVICE_GROUP}" >/dev/null 2>&1; then
    log "Creating system group ${SERVICE_GROUP}..."
    run_cmd groupadd --system "${SERVICE_GROUP}"
  fi
  if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
    log "Creating dedicated unprivileged service user ${SERVICE_USER}..."
    run_cmd useradd --system \
      --gid "${SERVICE_GROUP}" \
      --home-dir "${HUB_DIR}" \
      --no-create-home \
      --shell /usr/sbin/nologin \
      --comment "Chattering Unprivileged Hub" \
      "${SERVICE_USER}"
  fi

  # Security invariant (design/120): service user must NEVER belong to chattering-people or wheel/sudo
  if [[ "$DRY_RUN" != "1" ]]; then
    local svc_groups
    svc_groups=" $(id -Gn "${SERVICE_USER}") "
    if [[ "$svc_groups" == *" ${PEOPLE_GROUP} "* ]]; then
      die "Security invariant violated: ${SERVICE_USER} must NOT be a member of ${PEOPLE_GROUP}."
    fi
  fi

  # 2. Create /var/lib/chattering directory layout with exact design/120 modes
  log "Provisioning hub state directories under ${HUB_DIR}..."
  run_cmd install -d -o "${SERVICE_USER}" -g "${SERVICE_GROUP}" -m 0755 "${HUB_DIR}"
  run_cmd install -d -o "${SERVICE_USER}" -g "${SERVICE_GROUP}" -m 0700 \
    "${HUB_DIR}/config" \
    "${HUB_DIR}/config/pi-agent" \
    "${HUB_DIR}/data" \
    "${HUB_DIR}/cache" \
    "${HUB_DIR}/notes"
  run_cmd install -d -o "${SERVICE_USER}" -g "${SERVICE_GROUP}" -m 0755 "${HUB_DIR}/runtime"
  run_cmd install -d -o root -g root -m 0755 "${HUB_DIR}/people"

  if command -v setfacl >/dev/null 2>&1; then
    # Default inherited read/traverse ACL on people dropboxes so hub can read declared transcripts
    run_cmd setfacl -m "d:u:${SERVICE_USER}:rX" "${HUB_DIR}/people" 2>/dev/null || true
  fi

  # 3. Sync/install Chattering application code & locked runtime dependencies
  if [[ "${REPO_ROOT}" != "${APP_DIR}" ]]; then
    log "Syncing Chattering application to ${APP_DIR}..."
    run_cmd install -d -o root -g root -m 0755 "${APP_DIR}"
    if [[ "$DRY_RUN" == "1" ]]; then
      log "[dry-run] Would copy ${REPO_ROOT} -> ${APP_DIR}"
    elif command -v rsync >/dev/null 2>&1; then
      rsync -a --delete \
        --exclude '.git' \
        --exclude 'runtime/node_modules' \
        --exclude 'android' \
        "${REPO_ROOT}/" "${APP_DIR}/"
    else
      tar -C "${REPO_ROOT}" --exclude='.git' --exclude='runtime/node_modules' --exclude='android' -cf - . | tar -C "${APP_DIR}" -xf -
    fi
  fi

  if [[ "$DRY_RUN" == "1" ]]; then
    log "[dry-run] Would run npm ci --prefix ${APP_DIR}/runtime --omit=dev --no-audit --no-fund"
  else
    log "Installing locked runtime dependencies..."
    npm ci --prefix "${APP_DIR}/runtime" --omit=dev --no-audit --no-fund
    chown -R root:root "${APP_DIR}"
    chmod -R a+rX "${APP_DIR}"
  fi
  install_agent_clis_if_needed "${node_bin}"

  # 4. Install root-owned chattering-as mediator (mode 0755)
  local mediator_src="${APP_DIR}/install/chattering-as"
  [[ -f "${mediator_src}" || "$DRY_RUN" == "1" ]] || die "Mediator source missing at ${mediator_src}"
  log "Installing root-owned mediator to ${MEDIATOR_DST}..."
  run_cmd install -o root -g root -m 0755 "${mediator_src}" "${MEDIATOR_DST}"

  # 5. Install hardened visudo-validated sudoers rule (design/105, design/120)
  log "Installing hardened sudoers rule to ${SUDOERS_DST}..."
  if [[ "$DRY_RUN" == "1" ]]; then
    log "[dry-run] Would validate and install ${SUDOERS_DST}"
  else
    local tmp_sudoers
    tmp_sudoers="$(mktemp)"
    cat > "${tmp_sudoers}" <<EOF
# Chattering Unprivileged Hub account mediator (design/105, design/120)
# Allows ONLY user \`${SERVICE_USER}\` to execute ONLY root-owned \`${MEDIATOR_DST}\`
# as accounts in group \`${PEOPLE_GROUP}\` (never root, never other system users).
Defaults!${MEDIATOR_DST} closefrom_override
Defaults:${SERVICE_USER} !requiretty
${SERVICE_USER} ALL=(%${PEOPLE_GROUP}) NOPASSWD:SETENV: ${MEDIATOR_DST}
EOF
    chmod 0440 "${tmp_sudoers}"
    visudo -cf "${tmp_sudoers}" >/dev/null || { rm -f "${tmp_sudoers}"; die "visudo validation failed"; }
    mv -f "${tmp_sudoers}" "${SUDOERS_DST}"
    chown root:root "${SUDOERS_DST}"
    chmod 0440 "${SUDOERS_DST}"
  fi

  # 6. Create /etc/chattering/env (0640 root:chattering) without clobbering existing secrets
  log "Ensuring environment file at ${ENV_FILE}..."
  run_cmd install -d -o root -g "${SERVICE_GROUP}" -m 0750 "$(dirname "${ENV_FILE}")"
  if [[ ! -f "${ENV_FILE}" ]]; then
    if [[ "$DRY_RUN" == "1" ]]; then
      log "[dry-run] Would generate ${ENV_FILE} with random vault/secrets keys and CHATTERING_DRAIN_GRACE_MS=3000"
    else
      local vault_key secrets_key gateway_key connectors_key
      vault_key="$(openssl rand -hex 32)"
      secrets_key="$(openssl rand -hex 32)"
      gateway_key="$(openssl rand -hex 32)"
      connectors_key="$(openssl rand -hex 32)"
      (
        umask 0077
        install -o root -g "${SERVICE_GROUP}" -m 0640 /dev/null "${ENV_FILE}"
        cat > "${ENV_FILE}" <<EOF
# Chattering Team Hub runtime secrets & overrides (mode 0640 root:${SERVICE_GROUP})
CHATTERING_ENV_VAULT_KEY=${vault_key}
CHATTERING_SECRETS_KEY=${secrets_key}
CHATTERING_AI_GATEWAY_KEY=${gateway_key}
CHATTERING_CONNECTORS_KEY=${connectors_key}
CHATTERING_DRAIN_GRACE_MS=3000
${DOMAIN:+CHATTERING_PUBLIC_URL=https://${DOMAIN}}
${DOMAIN:+CHATTERING_ALLOWED_HOSTS=${DOMAIN}}
EOF
      )
      chown "root:${SERVICE_GROUP}" "${ENV_FILE}"
      chmod 0640 "${ENV_FILE}"
    fi
  elif [[ "$DRY_RUN" != "1" ]]; then
    if [[ -n "$DOMAIN" ]] && ! grep -q '^CHATTERING_PUBLIC_URL=' "${ENV_FILE}"; then
      printf '\nCHATTERING_PUBLIC_URL=https://%s\nCHATTERING_ALLOWED_HOSTS=%s\n' "$DOMAIN" "$DOMAIN" >> "${ENV_FILE}"
    fi
    if ! grep -q '^CHATTERING_DRAIN_GRACE_MS=' "${ENV_FILE}"; then
      printf '\nCHATTERING_DRAIN_GRACE_MS=3000\n' >> "${ENV_FILE}"
    fi
  fi

  # 7. Write hardened systemd service unit
  log "Writing systemd unit ${SERVICE_UNIT}..."
  if [[ "$DRY_RUN" == "1" ]]; then
    log "[dry-run] Would write ${SERVICE_UNIT} (User=${SERVICE_USER}, CHATTERING_UNPRIVILEGED_HUB=1)"
  else
    cat > "${SERVICE_UNIT}" <<EOF
[Unit]
Description=Chattering Team Hub (Unprivileged Mode)
Documentation=https://github.com/MaximeRivest/chattering
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_GROUP}
WorkingDirectory=${APP_DIR}
EnvironmentFile=-${ENV_FILE}
Environment=NODE_ENV=production
Environment=HOME=${HUB_DIR}
Environment=PORT=${PORT}
Environment=CHATTERING_HOST=127.0.0.1
Environment=CHATTERING_TLS_PORT=0
Environment=CHATTERING_PREVIEW_PORT=${PREVIEW_PORT}
Environment=CHATTERING_PREVIEW_TLS_PORT=0
Environment=CHATTERING_UNPRIVILEGED_HUB=1
Environment=CHATTERING_HUB_DIR=${HUB_DIR}
Environment=CHATTERING_PEOPLE_DIR=${HUB_DIR}/people
Environment=CHATTERING_RUNTIME_DIR=${HUB_DIR}/runtime
Environment=CHATTERING_AS=${MEDIATOR_DST}
Environment=CHATTERING_NODE=${node_bin}
ExecStart=${node_bin} ${APP_DIR}/server.js
Restart=on-failure
RestartSec=3
TimeoutStopSec=30
UMask=0077
LimitNOFILE=65536

# Security hardening compatible with sudo chattering-as:
# NOTE: NoNewPrivileges MUST stay "no" and ProtectHome MUST stay "no" so the
# root-owned setuid sudo mediator can switch to %${PEOPLE_GROUP} user homes.
NoNewPrivileges=no
ProtectHome=no
ProtectSystem=full
PrivateTmp=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=false

[Install]
WantedBy=multi-user.target
EOF
    chmod 0644 "${SERVICE_UNIT}"
  fi

  # 8. Optional Caddy HTTPS proxy
  install_caddy_if_needed

  # 9. Start services & verify health + hub-status
  if [[ "$NO_START" != "1" && "$DRY_RUN" != "1" ]]; then
    if command -v systemctl >/dev/null 2>&1; then
      log "Reloading systemd and starting chattering.service..."
      systemctl daemon-reload
      systemctl enable --now chattering.service
      if [[ "$WITH_CADDY" == "1" ]]; then
        systemctl enable --now caddy.service || systemctl reload caddy.service || true
      fi

      log "Waiting for http://127.0.0.1:${PORT}/health ..."
      local ok="0"
      for _ in $(seq 1 30); do
        if curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
          ok="1"
          break
        fi
        sleep 1
      done
      [[ "$ok" == "1" ]] || die "chattering.service did not answer /health within 30s (inspect: journalctl -u chattering -n 100)"
      log "Health check OK!"
    fi
  fi

  # 10. Run scripts/hub-status.js as the unprivileged service user to report readiness
  log "Running unprivileged hub readiness check (scripts/hub-status.js)..."
  if [[ "$DRY_RUN" == "1" ]]; then
    log "[dry-run] Would run: sudo -u ${SERVICE_USER} env CHATTERING_UNPRIVILEGED_HUB=1 CHATTERING_HUB_DIR=${HUB_DIR} ${node_bin} ${APP_DIR}/scripts/hub-status.js"
  else
    sudo -u "${SERVICE_USER}" env \
      HOME="${HUB_DIR}" \
      CHATTERING_UNPRIVILEGED_HUB=1 \
      CHATTERING_HUB_DIR="${HUB_DIR}" \
      CHATTERING_PEOPLE_DIR="${HUB_DIR}/people" \
      CHATTERING_RUNTIME_DIR="${HUB_DIR}/runtime" \
      CHATTERING_AS="${MEDIATOR_DST}" \
      "${node_bin}" "${APP_DIR}/scripts/hub-status.js" || true
  fi

  local bootstrap_url="http://127.0.0.1:${PORT}"
  if [[ -n "$DOMAIN" ]]; then
    bootstrap_url="https://${DOMAIN}"
  fi

  local cli_summary="sudo npm install -g @anthropic-ai/claude-code @openai/codex"
  if [[ "$WITH_AGENT_CLIS" == "1" ]]; then
    cli_summary="installed via --with-agent-clis (claude, codex; verify in Settings -> agents)"
  fi

  cat <<EOF

====================================================================
Chattering Team Hub installed!
  App directory : ${APP_DIR}
  Hub state     : ${HUB_DIR} (owned by ${SERVICE_USER}:${SERVICE_GROUP})
  Env & keys    : ${ENV_FILE}
  Service       : systemctl status chattering
  Bootstrap URL : ${bootstrap_url}
  Owner token   : sudo cat ${HUB_DIR}/cache/lan-token
  Bundled agent : pi (ready on Day 1)
  Optional CLIs : ${cli_summary}

Next steps:
  1. Sign in with the owner token above and open Settings -> team.
  2. Complete the Team Setup Wizard (domain, OIDC SSO, isolation, budgets).
  3. Add Linux team accounts to group '${PEOPLE_GROUP}' and link them in Settings -> people.
  4. Optional: install Claude Code / Codex globally if desired and verify in Settings -> agents.
====================================================================
EOF
}

main "$@"
