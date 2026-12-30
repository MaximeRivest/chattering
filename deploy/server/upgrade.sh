#!/usr/bin/env bash
# upgrade.sh — Zero-drop safe upgrade helper for Chattering Team Hub
# (design/124, design/128).
#
# Performs a disciplined, reversible production upgrade:
#   1. Pre-flight check on GET /health and GET /ready
#   2. Consistent online pre-upgrade backup via deploy/server/backup-restore.sh
#      (plus archive integrity verification)
#   3. Wait for active agent runs to drain to 0 (GET /ready or /api/app/status)
#      up to --wait-idle seconds before touching the live process
#   4. Apply code/image update (systemd git ff-only + npm ci, or Docker Compose)
#   5. Restart cleanly and verify GET /health, GET /ready, and scripts/hub-status.js
#   6. On any post-upgrade failure, print exact copy-pasteable rollback commands
#
# Usage:
#   bash deploy/server/upgrade.sh [options]
#   bash deploy/server/upgrade.sh --dry-run
#   bash deploy/server/upgrade.sh --help

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
BACKUP_SCRIPT="${SCRIPT_DIR}/backup-restore.sh"

MODE="auto"            # auto | systemd | docker | manual
APP_DIR="${CHATTERING_APP_DIR:-${REPO_ROOT}}"
HUB_DIR="${CHATTERING_HUB_DIR:-/var/lib/chattering}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/chattering}"
COMPOSE_DIR="${SCRIPT_DIR}"
DOCKER_SERVICE="${CHATTERING_DOCKER_SERVICE:-chattering}"
FORCE_DOCKER_VOLUME="0"
SERVICE_NAME="${CHATTERING_SERVICE:-chattering}"
USER_SYSTEMD="0"
HUB_URL="${CHATTERING_URL:-http://127.0.0.1:${PORT:-7433}}"
TOKEN="${CHATTERING_TOKEN:-}"
TOKEN_FILE="${CHATTERING_TOKEN_FILE:-}"
WAIT_IDLE_SEC="120"
POLL_INTERVAL_SEC="2"
VERIFY_TIMEOUT_SEC="45"
KEEP_BACKUPS="10"
SKIP_BACKUP="0"
SKIP_PULL="0"
SKIP_HUB_STATUS="0"
FORCE="0"
DRY_RUN="0"

BACKUP_STRATEGY="host"
BACKUP_ARCHIVE=""
PREV_GIT_REV=""

log()  { printf '[chattering-upgrade] %s\n' "$*"; }
warn() { printf '[chattering-upgrade] WARN: %s\n' "$*" >&2; }
die()  { printf '[chattering-upgrade] ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: bash deploy/server/upgrade.sh [options]

Options:
  --mode MODE            Deployment mode: auto, systemd, docker, or manual (default: auto)
  --app-dir DIR          Chattering application directory (default: repo root)
  --hub-dir DIR          Hub state directory for host backup-restore.sh (default: /var/lib/chattering)
  --backup-dir DIR       Host directory for pre-upgrade backup archive (default: /var/backups/chattering)
  --compose-dir DIR      Directory containing docker-compose.yml (default: deploy/server)
  --docker-service NAME  Docker Compose service name (default: chattering)
  --docker-volume        Force taking pre-upgrade backup inside the Docker container (/var/lib/chattering)
  --service NAME         systemd service unit name (default: chattering)
  --user-systemd         Use `systemctl --user` instead of system `systemctl`
  --url URL              Loopback/internal Hub URL for /health & /ready probes (default: http://127.0.0.1:7433)
  --token TOKEN          Optional owner bearer token for /api/app/status fallback
  --token-file FILE      Optional path to file containing owner bearer token
  --wait-idle SEC        Max seconds to wait for activeRuns == 0 before restarting (default: 120)
  --poll-interval SEC    Seconds between idle/readiness polls (default: 2)
  --verify-timeout SEC   Max seconds to wait for /health & /ready after restart (default: 45)
  --keep N               Retain newest N pre-upgrade backups (default: 10)
  --skip-backup          Skip pre-upgrade backup-restore.sh snapshot (NOT recommended)
  --skip-pull            Skip git pull / docker compose pull/build (restart & verify only)
  --skip-hub-status      Skip `node scripts/hub-status.js` post-upgrade check
  --force                Proceed even if active runs do not drain within --wait-idle
  --dry-run              Print planned steps and inspect readiness without mutating anything
  -h, --help             Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode) MODE="${2:?missing value for --mode}"; shift 2 ;;
    --app-dir) APP_DIR="${2:?missing value for --app-dir}"; shift 2 ;;
    --hub-dir) HUB_DIR="${2:?missing value for --hub-dir}"; shift 2 ;;
    --backup-dir) BACKUP_DIR="${2:?missing value for --backup-dir}"; shift 2 ;;
    --compose-dir) COMPOSE_DIR="${2:?missing value for --compose-dir}"; shift 2 ;;
    --docker-service) DOCKER_SERVICE="${2:?missing value for --docker-service}"; shift 2 ;;
    --docker-volume) FORCE_DOCKER_VOLUME="1"; shift ;;
    --service) SERVICE_NAME="${2:?missing value for --service}"; shift 2 ;;
    --user-systemd) USER_SYSTEMD="1"; shift ;;
    --url) HUB_URL="${2:?missing value for --url}"; shift 2 ;;
    --token) TOKEN="${2:?missing value for --token}"; shift 2 ;;
    --token-file) TOKEN_FILE="${2:?missing value for --token-file}"; shift 2 ;;
    --wait-idle) WAIT_IDLE_SEC="${2:?missing value for --wait-idle}"; shift 2 ;;
    --poll-interval) POLL_INTERVAL_SEC="${2:?missing value for --poll-interval}"; shift 2 ;;
    --verify-timeout) VERIFY_TIMEOUT_SEC="${2:?missing value for --verify-timeout}"; shift 2 ;;
    --keep) KEEP_BACKUPS="${2:?missing value for --keep}"; shift 2 ;;
    --skip-backup) SKIP_BACKUP="1"; shift ;;
    --skip-pull) SKIP_PULL="1"; shift ;;
    --skip-hub-status) SKIP_HUB_STATUS="1"; shift ;;
    --force) FORCE="1"; shift ;;
    --dry-run) DRY_RUN="1"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "Unknown option: $1 (try --help)" ;;
  esac
done

case "$MODE" in
  auto|systemd|docker|manual) ;;
  *) die "Invalid --mode: ${MODE} (expected auto, systemd, docker, or manual)" ;;
esac

HUB_URL="${HUB_URL%/}"

if [[ -z "$TOKEN" && -n "$TOKEN_FILE" && -r "$TOKEN_FILE" ]]; then
  TOKEN="$(tr -d '[:space:]' < "$TOKEN_FILE")"
fi

run_cmd() {
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '[chattering-upgrade] [dry-run]'
    for arg in "$@"; do printf ' %q' "$arg"; done
    printf '\n'
    return 0
  fi
  "$@"
}

systemctl_cmd() {
  if [[ "$USER_SYSTEMD" == "1" ]]; then
    systemctl --user "$@"
  else
    systemctl "$@"
  fi
}

detect_mode() {
  if [[ "$MODE" != "auto" ]]; then
    printf '%s' "$MODE"
    return 0
  fi
  if command -v systemctl >/dev/null 2>&1; then
    if systemctl_cmd list-unit-files "${SERVICE_NAME}.service" >/dev/null 2>&1 && \
       systemctl_cmd list-unit-files "${SERVICE_NAME}.service" 2>/dev/null | grep -q "${SERVICE_NAME}\.service"; then
      printf 'systemd'
      return 0
    fi
  fi
  if command -v docker >/dev/null 2>&1 && [[ -f "${COMPOSE_DIR}/docker-compose.yml" ]]; then
    if docker compose -f "${COMPOSE_DIR}/docker-compose.yml" ps --services 2>/dev/null | grep -qx "${DOCKER_SERVICE}"; then
      printf 'docker'
      return 0
    fi
  fi
  printf 'manual'
}

# Resolve whether pre-upgrade backup reads a host bind-mount directory or runs
# inside the Docker Compose container (default named volume `chattering_state`).
resolve_backup_strategy() {
  local resolved_mode="$1"
  if [[ "$resolved_mode" != "docker" ]]; then
    printf 'host'
    return 0
  fi
  if [[ "$FORCE_DOCKER_VOLUME" == "1" ]]; then
    printf 'docker-container'
    return 0
  fi
  if [[ -d "$HUB_DIR" ]] && ( [[ -d "${HUB_DIR}/config" ]] || [[ -d "${HUB_DIR}/data" ]] || [[ -d "${HUB_DIR}/notes" ]] ); then
    printf 'host'
    return 0
  fi
  printf 'docker-container'
}

prune_pre_upgrade_backups() {
  local out_dir="$1"
  if [[ "${KEEP_BACKUPS}" =~ ^[0-9]+$ && "${KEEP_BACKUPS}" -gt 0 ]]; then
    local old_archives=()
    while IFS= read -r line; do
      [[ -n "$line" ]] && old_archives+=("$line")
    done < <(ls -1t "${out_dir}"/chattering-pre-upgrade-*.tar.gz 2>/dev/null | tail -n +"$((KEEP_BACKUPS + 1))" || true)
    for old in "${old_archives[@]}"; do
      log "Pruning old pre-upgrade backup: ${old}"
      rm -f "$old"
    done
  fi
}

docker_container_backup() {
  local compose_file="$1"
  local archive_path="$2"
  local out_dir
  out_dir="$(dirname "$archive_path")"
  if ! mkdir -p "$out_dir" 2>/dev/null || [[ ! -w "$out_dir" ]]; then
    die "Backup directory '${out_dir}' is not writable. Pass --backup-dir ./backups or run with sudo."
  fi
  command -v docker >/dev/null 2>&1 || die "docker CLI is required to back up a Docker named volume."
  [[ -f "$compose_file" ]] || die "docker-compose.yml not found at ${compose_file}"

  local tmp_host
  tmp_host="$(mktemp "${out_dir}/.chattering-pre-upgrade.XXXXXX.tmp")"
  chmod 0600 "$tmp_host"
  local container_tmp="/tmp/chattering-pre-upgrade-$(date -u +%Y%m%dT%H%M%SZ)-$$.tar.gz"

  local is_running="0"
  if docker compose -f "$compose_file" ps --status running --services 2>/dev/null | grep -qx "${DOCKER_SERVICE}"; then
    is_running="1"
  fi

  local container_script='
    set -euo pipefail
    umask 0077
    out="$1"
    trap '\''rm -f "$out"'\'' EXIT
    bash /opt/chattering/deploy/server/backup-restore.sh backup --hub-dir /var/lib/chattering --out "$out" >&2
    bash /opt/chattering/deploy/server/backup-restore.sh verify "$out" >&2
    cat "$out"
  '

  if [[ "$is_running" == "1" ]]; then
    log "Running online SQLite backup & verify inside running container '${DOCKER_SERVICE}'..."
    if ! docker compose -f "$compose_file" exec -T "${DOCKER_SERVICE}" bash -c "$container_script" _ "$container_tmp" > "$tmp_host"; then
      rm -f "$tmp_host"
      die "Container pre-upgrade backup failed inside service '${DOCKER_SERVICE}'."
    fi
  else
    log "Container '${DOCKER_SERVICE}' is not running; taking backup from Docker volume via one-shot container..."
    if ! docker compose -f "$compose_file" run --rm --no-deps -T --entrypoint bash "${DOCKER_SERVICE}" -c "$container_script" _ "$container_tmp" > "$tmp_host"; then
      rm -f "$tmp_host"
      die "One-shot container backup failed for service '${DOCKER_SERVICE}'."
    fi
  fi

  if [[ ! -s "$tmp_host" ]]; then
    rm -f "$tmp_host"
    die "Container backup produced an empty archive at ${archive_path}."
  fi
  chmod 0600 "$tmp_host"
  mv -f "$tmp_host" "$archive_path"

  if command -v sqlite3 >/dev/null 2>&1 || command -v node >/dev/null 2>&1; then
    bash "$BACKUP_SCRIPT" verify "$archive_path"
  else
    log "Saved container-verified archive to ${archive_path} ($(wc -c < "$archive_path" | tr -d ' ') bytes)."
  fi

  prune_pre_upgrade_backups "$out_dir"
}

# HTTP helper using curl (or Node fetch fallback) returning "<http_code>\n<body>"
http_get_with_code() {
  local url="$1"
  local auth_hdr="${2:-}"
  if command -v curl >/dev/null 2>&1; then
    local out
    if [[ -n "$auth_hdr" ]]; then
      out="$(curl -sS --max-time 5 -H "Authorization: Bearer ${auth_hdr}" -w '\n%{http_code}' "$url" 2>/dev/null || printf '\n000')"
    else
      out="$(curl -sS --max-time 5 -w '\n%{http_code}' "$url" 2>/dev/null || printf '\n000')"
    fi
    local code="${out##*$'\n'}"
    local body="${out%$'\n'*}"
    printf '%s\n%s' "$code" "$body"
  elif command -v node >/dev/null 2>&1; then
    node -e '
      const [url, tok] = process.argv.slice(1);
      const headers = tok ? { Authorization: "Bearer " + tok } : {};
      fetch(url, { headers, signal: AbortSignal.timeout(5000) })
        .then(async r => { console.log(r.status + "\n" + await r.text()); })
        .catch(() => console.log("000\n"));
    ' "$url" "$auth_hdr"
  else
    die "Neither curl nor node is available for HTTP readiness checks."
  fi
}

json_field() {
  local json_text="$1"
  local field="$2"
  if command -v node >/dev/null 2>&1; then
    node -e '
      try {
        const obj = JSON.parse(process.argv[1] || "{}");
        const val = obj[process.argv[2]];
        process.stdout.write(val === undefined || val === null ? "" : String(val));
      } catch {}
    ' "$json_text" "$field"
  else
    printf ''
  fi
}

# Query activeRuns from GET /ready (preferred, unauthenticated) with fallback to /api/app/status.
query_active_runs() {
  local resp code body runs
  resp="$(http_get_with_code "${HUB_URL}/ready")"
  code="$(printf '%s' "$resp" | head -n 1)"
  body="$(printf '%s' "$resp" | tail -n +2)"
  if [[ "$code" == "200" || "$code" == "503" ]]; then
    runs="$(json_field "$body" "activeRuns")"
    if [[ "$runs" =~ ^[0-9]+$ ]]; then
      printf '%s' "$runs"
      return 0
    fi
  fi
  if [[ -n "$TOKEN" ]]; then
    resp="$(http_get_with_code "${HUB_URL}/api/app/status" "$TOKEN")"
    code="$(printf '%s' "$resp" | head -n 1)"
    body="$(printf '%s' "$resp" | tail -n +2)"
    if [[ "$code" == "200" ]]; then
      runs="$(json_field "$body" "activeRuns")"
      if [[ "$runs" =~ ^[0-9]+$ ]]; then
        printf '%s' "$runs"
        return 0
      fi
    fi
  fi
  printf '%s' "-1"
}

print_rollback_guidance() {
  local resolved_mode="$1"
  cat >&2 <<EOF

========================================================================
ROLLBACK GUIDANCE (Chattering Upgrade Did Not Verify Cleanly)
========================================================================
1. Inspect recent service logs:
EOF
  if [[ "$resolved_mode" == "systemd" ]]; then
    if [[ "$USER_SYSTEMD" == "1" ]]; then
      printf '     journalctl --user -u %s -n 100 --no-pager\n' "$SERVICE_NAME" >&2
    else
      printf '     sudo journalctl -u %s -n 100 --no-pager\n' "$SERVICE_NAME" >&2
    fi
    if [[ -n "$PREV_GIT_REV" ]]; then
      cat >&2 <<EOF
2. Roll back application code to the pre-upgrade commit (${PREV_GIT_REV}):
     cd "${APP_DIR}"
     git checkout "${PREV_GIT_REV}"
     npm ci --prefix runtime --omit=dev --no-audit --no-fund
     systemctl$([[ "$USER_SYSTEMD" == "1" ]] && printf ' --user') restart "${SERVICE_NAME}"
EOF
    fi
  elif [[ "$resolved_mode" == "docker" ]]; then
    cat >&2 <<EOF
     docker compose -f "${COMPOSE_DIR}/docker-compose.yml" logs --tail 100 "${DOCKER_SERVICE}"
2. Roll back container image tag in ${COMPOSE_DIR}/.env and re-run:
     docker compose -f "${COMPOSE_DIR}/docker-compose.yml" up -d
EOF
  fi
  if [[ -n "$BACKUP_ARCHIVE" ]]; then
    if [[ "$BACKUP_STRATEGY" == "docker-container" ]]; then
      cat >&2 <<EOF
3. If hub SQLite/config state must also be restored into the Docker volume from the verified pre-upgrade snapshot:
     docker compose -f "${COMPOSE_DIR}/docker-compose.yml" stop "${DOCKER_SERVICE}"
     docker compose -f "${COMPOSE_DIR}/docker-compose.yml" run --rm --no-deps -T --entrypoint bash "${DOCKER_SERVICE}" -c \\
       'umask 0077 && f="/tmp/restore.tar.gz" && trap "rm -f \$f" EXIT && cat > "\$f" && bash /opt/chattering/deploy/server/backup-restore.sh verify "\$f" && bash /opt/chattering/deploy/server/backup-restore.sh restore "\$f" --hub-dir /var/lib/chattering --force' \\
       < "${BACKUP_ARCHIVE}"
     docker compose -f "${COMPOSE_DIR}/docker-compose.yml" start "${DOCKER_SERVICE}"
EOF
    else
      cat >&2 <<EOF
3. If hub SQLite/config state must also be restored from the verified pre-upgrade snapshot:
     # Stop the hub first, then restore (backup-restore.sh saves .pre-restore-* automatically):
     bash "${BACKUP_SCRIPT}" verify "${BACKUP_ARCHIVE}"
     bash "${BACKUP_SCRIPT}" restore "${BACKUP_ARCHIVE}" --hub-dir "${HUB_DIR}" --force
EOF
    fi
  fi
  printf '========================================================================\n' >&2
}

main() {
  local resolved_mode
  resolved_mode="$(detect_mode)"
  BACKUP_STRATEGY="$(resolve_backup_strategy "$resolved_mode")"
  local compose_file="${COMPOSE_DIR}/docker-compose.yml"

  log "Mode        : ${resolved_mode}$([[ "$DRY_RUN" == "1" ]] && printf ' (DRY-RUN)' || true)"
  log "App dir     : ${APP_DIR}"
  if [[ "$BACKUP_STRATEGY" == "docker-container" ]]; then
    log "Backup path : docker-container (service '${DOCKER_SERVICE}':/var/lib/chattering -> ${BACKUP_DIR})"
  else
    log "Hub dir     : ${HUB_DIR}"
    log "Backup path : host (${HUB_DIR} -> ${BACKUP_DIR})"
  fi
  log "Hub URL     : ${HUB_URL}"
  log "Wait idle   : ${WAIT_IDLE_SEC}s (poll every ${POLL_INTERVAL_SEC}s)"

  if [[ -e "${APP_DIR}/.git" ]] && command -v git >/dev/null 2>&1; then
    PREV_GIT_REV="$(git -C "$APP_DIR" rev-parse --short HEAD 2>/dev/null || true)"
    [[ -n "$PREV_GIT_REV" ]] && log "Current git : ${PREV_GIT_REV}"
  fi

  # ---- Step 1: Pre-flight liveness & readiness probe -----------------------
  log "Step 1/5: Pre-flight health & readiness probe..."
  local pre_health pre_health_code pre_ready pre_ready_code pre_ready_body
  pre_health="$(http_get_with_code "${HUB_URL}/health")"
  pre_health_code="$(printf '%s' "$pre_health" | head -n 1)"
  pre_ready="$(http_get_with_code "${HUB_URL}/ready")"
  pre_ready_code="$(printf '%s' "$pre_ready" | head -n 1)"
  pre_ready_body="$(printf '%s' "$pre_ready" | tail -n +2)"

  if [[ "$pre_health_code" == "200" ]]; then
    local ready_preview="${pre_ready_body:-no-body}"
    if [[ "$ready_preview" == *"<html"* || "$ready_preview" == *"<!doctype"* || "${#ready_preview}" -gt 240 ]]; then
      ready_preview="non-json (${#pre_ready_body} bytes)"
    fi
    log "Hub /health=200, /ready=${pre_ready_code} (${ready_preview})"
  else
    warn "Hub at ${HUB_URL}/health did not answer 200 (got ${pre_health_code}); continuing cautiously."
  fi

  # ---- Step 2: Verified pre-upgrade backup snapshot ------------------------
  if [[ "$SKIP_BACKUP" == "1" ]]; then
    warn "Step 2/5: Skipping pre-upgrade backup (--skip-backup)."
  else
    local ts
    ts="$(date -u +%Y%m%dT%H%M%SZ)"
    BACKUP_ARCHIVE="${BACKUP_DIR}/chattering-pre-upgrade-${ts}.tar.gz"
    if [[ "$BACKUP_STRATEGY" == "docker-container" ]]; then
      log "Step 2/5: Taking consistent pre-upgrade SQLite backup from Docker service '${DOCKER_SERVICE}' -> ${BACKUP_ARCHIVE}"
      if [[ "$DRY_RUN" == "1" ]]; then
        if command -v docker >/dev/null 2>&1 && [[ -f "$compose_file" ]] && \
           docker compose -f "$compose_file" ps --status running --services 2>/dev/null | grep -qx "${DOCKER_SERVICE}"; then
          docker compose -f "$compose_file" exec -T "${DOCKER_SERVICE}" \
            bash /opt/chattering/deploy/server/backup-restore.sh backup \
            --hub-dir /var/lib/chattering \
            --out "/tmp/chattering-pre-upgrade-${ts}.tar.gz" \
            --dry-run
          log "[dry-run] Would verify archive inside container '${DOCKER_SERVICE}' and copy atomically to host: ${BACKUP_ARCHIVE}"
        else
          log "[dry-run] Backup source: Docker volume inside service '${DOCKER_SERVICE}' (/var/lib/chattering)"
          log "[dry-run] Would run inside container: docker compose -f ${compose_file} exec -T ${DOCKER_SERVICE} bash /opt/chattering/deploy/server/backup-restore.sh backup --hub-dir /var/lib/chattering --out /tmp/chattering-pre-upgrade-${ts}.tar.gz"
          log "[dry-run] Would verify archive inside container and save atomically to host: ${BACKUP_ARCHIVE}"
        fi
      else
        docker_container_backup "$compose_file" "$BACKUP_ARCHIVE"
      fi
    else
      [[ -x "$BACKUP_SCRIPT" || -f "$BACKUP_SCRIPT" ]] || die "Backup script not found: ${BACKUP_SCRIPT}"
      log "Step 2/5: Taking consistent pre-upgrade SQLite backup from host (${HUB_DIR}) -> ${BACKUP_ARCHIVE}"
      if [[ "$DRY_RUN" == "1" ]]; then
        if [[ -d "$HUB_DIR" ]]; then
          bash "$BACKUP_SCRIPT" backup --hub-dir "$HUB_DIR" --out "$BACKUP_ARCHIVE" --keep "$KEEP_BACKUPS" --dry-run
        else
          log "[dry-run] Would run: bash ${BACKUP_SCRIPT} backup --hub-dir ${HUB_DIR} --out ${BACKUP_ARCHIVE} --keep ${KEEP_BACKUPS}"
          log "[dry-run] Would run: bash ${BACKUP_SCRIPT} verify ${BACKUP_ARCHIVE}"
        fi
      else
        if ! mkdir -p "$BACKUP_DIR" 2>/dev/null || [[ ! -w "$BACKUP_DIR" ]]; then
          die "Backup directory '${BACKUP_DIR}' is not writable. Pass --backup-dir ./backups or run with sudo."
        fi
        bash "$BACKUP_SCRIPT" backup --hub-dir "$HUB_DIR" --out "$BACKUP_ARCHIVE" --keep "$KEEP_BACKUPS"
        bash "$BACKUP_SCRIPT" verify "$BACKUP_ARCHIVE"
        prune_pre_upgrade_backups "$BACKUP_DIR"
      fi
    fi
  fi

  # ---- Step 3: Wait for active agent runs to drain -------------------------
  log "Step 3/5: Waiting for active agent runs to drain (max ${WAIT_IDLE_SEC}s)..."
  if [[ "$pre_health_code" == "200" ]]; then
    local elapsed=0
    local active_runs
    active_runs="$(query_active_runs)"
    if [[ "$DRY_RUN" == "1" ]]; then
      log "[dry-run] Current activeRuns=${active_runs} (would wait up to ${WAIT_IDLE_SEC}s until activeRuns == 0)."
    else
      while [[ "$active_runs" =~ ^[0-9]+$ && "$active_runs" -gt 0 ]]; do
        if [[ "$elapsed" -ge "$WAIT_IDLE_SEC" ]]; then
          if [[ "$FORCE" == "1" ]]; then
            warn "Timed out after ${WAIT_IDLE_SEC}s with ${active_runs} active run(s); proceeding due to --force."
            break
          fi
          die "Aborted before restart: ${active_runs} active run(s) still working after ${WAIT_IDLE_SEC}s. Re-run later or pass --force."
        fi
        log "Waiting for ${active_runs} active run(s) to finish (${elapsed}s/${WAIT_IDLE_SEC}s)..."
        sleep "$POLL_INTERVAL_SEC"
        elapsed=$((elapsed + POLL_INTERVAL_SEC))
        active_runs="$(query_active_runs)"
      done
      if [[ "$active_runs" == "0" ]]; then
        log "Hub is idle (activeRuns=0); safe to apply upgrade."
      elif [[ "$active_runs" == "-1" ]]; then
        warn "Could not read activeRuns from /ready or /api/app/status; proceeding."
      fi
    fi
  else
    log "Hub is not currently running; skipping idle wait."
  fi

  # ---- Step 4: Apply update & restart cleanly ------------------------------
  log "Step 4/5: Applying update and restarting (${resolved_mode})..."
  if [[ "$resolved_mode" == "docker" ]]; then
    [[ -f "$compose_file" ]] || die "docker-compose.yml not found at ${compose_file}"
    if [[ "$SKIP_PULL" != "1" ]]; then
      if [[ -e "${APP_DIR}/.git" ]] && command -v git >/dev/null 2>&1; then
        run_cmd git -C "$APP_DIR" pull --ff-only
      fi
      run_cmd docker compose -f "$compose_file" build "${DOCKER_SERVICE}"
    fi
    run_cmd docker compose -f "$compose_file" up -d "${DOCKER_SERVICE}"
  elif [[ "$resolved_mode" == "systemd" ]]; then
    if [[ "$SKIP_PULL" != "1" ]]; then
      [[ -e "${APP_DIR}/.git" ]] && run_cmd git -C "$APP_DIR" pull --ff-only
      run_cmd npm ci --prefix "${APP_DIR}/runtime" --omit=dev --no-audit --no-fund
    fi
    run_cmd systemctl_cmd restart "${SERVICE_NAME}"
  else
    if [[ "$SKIP_PULL" != "1" ]]; then
      [[ -e "${APP_DIR}/.git" ]] && run_cmd git -C "$APP_DIR" pull --ff-only
      [[ -f "${APP_DIR}/runtime/package-lock.json" ]] && run_cmd npm ci --prefix "${APP_DIR}/runtime" --omit=dev --no-audit --no-fund
    fi
    log "Manual mode: restart your Chattering Hub process now, then re-verify /health and /ready."
  fi

  # ---- Step 5: Post-upgrade verification (/health, /ready, hub-status) -----
  log "Step 5/5: Post-upgrade verification..."
  if [[ "$DRY_RUN" == "1" ]]; then
    log "[dry-run] Would poll ${HUB_URL}/health (expect 200) and ${HUB_URL}/ready (expect 200 ready=true) up to ${VERIFY_TIMEOUT_SEC}s."
    if [[ "$resolved_mode" == "docker" ]]; then
      log "[dry-run] Skipping bare-metal unprivileged hub-status.js check in Docker mode."
    elif [[ "$SKIP_HUB_STATUS" != "1" ]]; then
      log "[dry-run] Would run: CHATTERING_HUB_DIR=${HUB_DIR} node ${APP_DIR}/scripts/hub-status.js"
    fi
    log "[dry-run] Upgrade plan verified cleanly."
    return 0
  fi

  if [[ "$resolved_mode" == "manual" ]]; then
    log "Skipping automatic restart probe in manual mode. Verify with:"
    log "  curl -fsS ${HUB_URL}/health && curl -fsS ${HUB_URL}/ready"
    log "  CHATTERING_HUB_DIR=${HUB_DIR} node ${APP_DIR}/scripts/hub-status.js"
    return 0
  fi

  local waited=0
  local verified="0"
  while [[ "$waited" -lt "$VERIFY_TIMEOUT_SEC" ]]; do
    local h r h_code r_code r_body r_ready
    h="$(http_get_with_code "${HUB_URL}/health")"
    h_code="$(printf '%s' "$h" | head -n 1)"
    r="$(http_get_with_code "${HUB_URL}/ready")"
    r_code="$(printf '%s' "$r" | head -n 1)"
    r_body="$(printf '%s' "$r" | tail -n +2)"
    r_ready="$(json_field "$r_body" "ready")"
    if [[ "$h_code" == "200" && "$r_code" == "200" && "$r_ready" == "true" ]]; then
      verified="1"
      log "Verified live Hub: /health=200, /ready=200 (${r_body})"
      break
    fi
    sleep "$POLL_INTERVAL_SEC"
    waited=$((waited + POLL_INTERVAL_SEC))
  done

  if [[ "$verified" != "1" ]]; then
    print_rollback_guidance "$resolved_mode"
    die "Post-upgrade verification FAILED: ${HUB_URL}/health and /ready did not report ready within ${VERIFY_TIMEOUT_SEC}s."
  fi

  if [[ "$resolved_mode" == "docker" ]]; then
    log "Skipping bare-metal unprivileged hub-status.js check in Docker mode (/health and /ready verified)."
  elif [[ "$SKIP_HUB_STATUS" != "1" && -f "${APP_DIR}/scripts/hub-status.js" ]] && command -v node >/dev/null 2>&1; then
    log "Running scripts/hub-status.js readiness check..."
    if ! CHATTERING_HUB_DIR="$HUB_DIR" node "${APP_DIR}/scripts/hub-status.js"; then
      warn "scripts/hub-status.js reported blockers/warnings (review output above)."
    fi
  fi

  log "Upgrade completed and verified cleanly."
}

main "$@"
