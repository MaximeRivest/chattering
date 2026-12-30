#!/usr/bin/env bash
# backup-restore.sh — Consistent online SQLite backup, integrity verification,
# and safe restore for Chattering Team Hub state (design/124).
#
# Backs up precious hub directories:
#   - config/  (settings.json, users.json, install-key.json, pi-agent/, tls/, themes/)
#   - data/    (v2-notebook.db, project-envs/state.db, audit-log.jsonl, shares, secrets)
#   - notes/   (durable notes, epics, project memory, access.json, vouches)
#
# Explicitly EXCLUDES transient rebuildable caches (`cache/`, `runtime/`, `people/`)
# and raw SQLite `-wal`/`-shm` sidecars. Every `.db`/`.sqlite` file is snapshotted
# consistently online (`sqlite3 .backup` or Node `node:sqlite` `VACUUM INTO`) and
# verified with `PRAGMA integrity_check` before archiving AND before restoring.
#
# Usage:
#   backup-restore.sh backup  [--hub-dir DIR] [--out FILE|DIR] [--keep N] [--dry-run]
#   backup-restore.sh verify  <archive.tar.gz>
#   backup-restore.sh restore <archive.tar.gz> [--hub-dir DIR] [--force] [--dry-run]

set -euo pipefail

HUB_DIR="${CHATTERING_HUB_DIR:-/var/lib/chattering}"
OUT_TARGET="${BACKUP_DIR:-/var/backups/chattering}"
KEEP_COUNT="${BACKUP_KEEP_COUNT:-0}"
DRY_RUN="0"
FORCE="0"

log()  { printf '[chattering-backup] %s\n' "$*"; }
warn() { printf '[chattering-backup] WARN: %s\n' "$*" >&2; }
die()  { printf '[chattering-backup] ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage:
  backup-restore.sh backup  [--hub-dir DIR] [--out FILE|DIR] [--keep N] [--dry-run]
  backup-restore.sh verify  <archive.tar.gz>
  backup-restore.sh restore <archive.tar.gz> [--hub-dir DIR] [--force] [--dry-run]

Options:
  --hub-dir DIR    Hub state root containing config/, data/, notes/ (default: /var/lib/chattering)
  --out FILE|DIR   Backup output file (.tar.gz) or directory (default: /var/backups/chattering)
  --keep N         Retain newest N backup archives in output directory (0 = keep all)
  --force          Allow restoring over a non-empty hub directory (saves .pre-restore snapshot first)
  --dry-run        Inspect and report planned actions without writing or modifying target state
  -h, --help       Show this help message
EOF
}

# Portable SHA-256 helper (sha256sum on Linux, shasum -a 256 on macOS)
hash_file() {
  local f="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$f" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$f" | awk '{print $1}'
  else
    node -e "const fs=require('fs'),c=require('crypto');process.stdout.write(c.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'));" "$f"
  fi
}

# Online-consistent SQLite snapshot: prefers `sqlite3 .backup`, falls back to Node `node:sqlite` VACUUM INTO.
sqlite_backup_consistent() {
  local src="$1"
  local dst="$2"
  mkdir -p "$(dirname "$dst")"
  rm -f "$dst" "${dst}-wal" "${dst}-shm"

  if command -v sqlite3 >/dev/null 2>&1; then
    local escaped_dst="${dst//\'/\'\'}"
    sqlite3 "$src" ".timeout 15000" ".backup '${escaped_dst}'"
  elif command -v node >/dev/null 2>&1; then
    node -e '
      const { DatabaseSync } = require("node:sqlite");
      const src = process.argv[1], dst = process.argv[2];
      const db = new DatabaseSync(src, { open: true });
      try {
        db.exec("PRAGMA busy_timeout = 15000;");
        const escaped = dst.replace(/\x27/g, "\x27\x27");
        db.exec(`VACUUM INTO \x27${escaped}\x27;`);
      } finally {
        db.close();
      }
    ' "$src" "$dst"
  else
    die "Neither sqlite3 nor node is available to perform a consistent SQLite backup of ${src}"
  fi
}

# Verifies SQLite PRAGMA integrity_check === "ok"
sqlite_integrity_check() {
  local file="$1"
  local res=""
  if command -v sqlite3 >/dev/null 2>&1; then
    res="$(sqlite3 -readonly "$file" "PRAGMA integrity_check;" 2>&1 || true)"
  elif command -v node >/dev/null 2>&1; then
    res="$(node -e '
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1], { readOnly: true });
      try {
        const rows = db.prepare("PRAGMA integrity_check;").all();
        console.log(rows.map(r => Object.values(r)[0]).join("\n"));
      } finally {
        db.close();
      }
    ' "$file" 2>&1 || true)"
  else
    die "Neither sqlite3 nor node is available to check SQLite integrity of ${file}"
  fi

  if [[ "$res" != "ok" ]]; then
    die "SQLite integrity check FAILED for ${file}: ${res}"
  fi
}

cmd_backup() {
  [[ -d "$HUB_DIR" ]] || die "Hub directory does not exist: ${HUB_DIR}"

  local ts archive_path out_dir
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  if [[ "$OUT_TARGET" == *.tar.gz || "$OUT_TARGET" == *.tgz ]]; then
    archive_path="$OUT_TARGET"
    out_dir="$(dirname "$archive_path")"
  else
    out_dir="$OUT_TARGET"
    archive_path="${out_dir}/chattering-backup-${ts}.tar.gz"
  fi

  local scopes=()
  for d in config data notes; do
    if [[ -d "${HUB_DIR}/${d}" ]]; then
      scopes+=("$d")
    fi
  done
  [[ ${#scopes[@]} -gt 0 ]] || die "No config/, data/, or notes/ directory found under ${HUB_DIR}"

  local dbs=()
  local regular_count=0
  for scope in "${scopes[@]}"; do
    while IFS= read -r -d '' f; do
      local rel="${f#"${HUB_DIR}/"}"
      case "$rel" in
        *.db-wal|*.db-shm|*.sqlite-wal|*.sqlite-shm|*.tmp|*.tmp.*) continue ;;
        *.db|*.sqlite) dbs+=("$rel") ;;
        *) regular_count=$((regular_count + 1)) ;;
      esac
    done < <(find "${HUB_DIR}/${scope}" -type f -print0)
  done

  if [[ "$DRY_RUN" == "1" ]]; then
    log "[dry-run] Hub dir    : ${HUB_DIR}"
    log "[dry-run] Output     : ${archive_path}"
    log "[dry-run] Scopes     : ${scopes[*]} (excluding cache/, runtime/, people/)"
    log "[dry-run] Plain files: ${regular_count}"
    log "[dry-run] SQLite DBs : ${#dbs[@]}"
    for db_rel in "${dbs[@]}"; do
      log "[dry-run]   - ${db_rel} (consistent online backup + PRAGMA integrity_check)"
    done
    return 0
  fi

  mkdir -p "$out_dir"
  local stage
  stage="$(mktemp -d)"
  chmod 0700 "$stage"
  trap 'rm -rf "${stage:-}"' EXIT

  # 1. Copy non-SQLite regular files preserving relative layout
  for scope in "${scopes[@]}"; do
    mkdir -p "${stage}/${scope}"
    while IFS= read -r -d '' f; do
      local rel="${f#"${HUB_DIR}/"}"
      case "$rel" in
        *.db|*.sqlite|*.db-wal|*.db-shm|*.sqlite-wal|*.sqlite-shm|*.tmp|*.tmp.*) continue ;;
      esac
      mkdir -p "${stage}/$(dirname "$rel")"
      cp -p "$f" "${stage}/${rel}"
    done < <(find "${HUB_DIR}/${scope}" -type f -print0)
  done

  # 2. Online-safe consistent SQLite snapshots + integrity verification
  local db_manifest_lines=""
  for db_rel in "${dbs[@]}"; do
    log "Snapshotting SQLite database: ${db_rel}"
    sqlite_backup_consistent "${HUB_DIR}/${db_rel}" "${stage}/${db_rel}"
    sqlite_integrity_check "${stage}/${db_rel}"
    local db_sha db_size
    db_sha="$(hash_file "${stage}/${db_rel}")"
    db_size="$(wc -c < "${stage}/${db_rel}" | tr -d ' ')"
    db_manifest_lines+="${db_rel}|${db_size}|${db_sha}"$'\n'
  done

  # 3. Generate SHA256SUMS for every file in the backup
  local files_count=0
  : > "${stage}/SHA256SUMS"
  while IFS= read -r -d '' f; do
    local rel="${f#"${stage}/"}"
    [[ "$rel" == "SHA256SUMS" || "$rel" == "backup-manifest.json" ]] && continue
    local h
    h="$(hash_file "$f")"
    printf '%s  %s\n' "$h" "$rel" >> "${stage}/SHA256SUMS"
    files_count=$((files_count + 1))
  done < <(find "${stage}" -type f -print0 | sort -z)

  # 4. Write structured backup-manifest.json
  local created_iso
  created_iso="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  local host_name
  host_name="$(hostname 2>/dev/null || printf 'unknown')"
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("fs");
      const [outFile, createdAt, hubDir, hostname, filesCount, dbLines] = process.argv.slice(1);
      const databases = dbLines.split("\n").filter(Boolean).map(line => {
        const [relPath, bytes, sha256] = line.split("|");
        return { relPath, bytes: Number(bytes), sha256, integrity: "ok" };
      });
      const manifest = {
        version: 1,
        createdAt,
        hubDir,
        hostname,
        excluded: ["cache", "runtime", "people"],
        filesCount: Number(filesCount),
        databases,
        integrity: "ok",
      };
      fs.writeFileSync(outFile, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
    ' "${stage}/backup-manifest.json" "$created_iso" "$HUB_DIR" "$host_name" "$files_count" "$db_manifest_lines"
  else
    cat > "${stage}/backup-manifest.json" <<EOF
{
  "version": 1,
  "createdAt": "${created_iso}",
  "hubDir": "${HUB_DIR}",
  "hostname": "${host_name}",
  "filesCount": ${files_count},
  "integrity": "ok"
}
EOF
  fi

  # 5. Atomic tar.gz archive creation (0600, unpredictable mktemp path)
  local tmp_archive
  tmp_archive="$(mktemp "${out_dir}/.chattering-backup.XXXXXX.tmp")"
  chmod 0600 "${tmp_archive}"
  tar -C "${stage}" -czf "${tmp_archive}" .
  chmod 0600 "${tmp_archive}"
  mv -f "${tmp_archive}" "${archive_path}"
  local archive_bytes
  archive_bytes="$(wc -c < "${archive_path}" | tr -d ' ')"

  # 6. Record last-backup.json inside HUB_DIR/data/ (best-effort) so /api/team/backup-info sees it
  if [[ -d "${HUB_DIR}/data" && -w "${HUB_DIR}/data" ]]; then
    local meta_tmp
    meta_tmp="$(mktemp "${HUB_DIR}/data/.last-backup.XXXXXX.tmp")"
    chmod 0600 "${meta_tmp}"
    if command -v node >/dev/null 2>&1; then
      node -e '
        const fs = require("node:fs");
        const [outFile, createdAt, archivePath, sizeBytes, databasesCount, filesCount] = process.argv.slice(1);
        fs.writeFileSync(outFile, JSON.stringify({
          createdAt,
          archivePath,
          sizeBytes: Number(sizeBytes),
          databasesCount: Number(databasesCount),
          filesCount: Number(filesCount),
          integrity: "ok",
        }, null, 2) + "\n", { mode: 0o600 });
      ' "${meta_tmp}" "$created_iso" "$archive_path" "$archive_bytes" "${#dbs[@]}" "$files_count"
    else
      cat > "${meta_tmp}" <<EOF
{
  "createdAt": "${created_iso}",
  "archivePath": "${archive_path//\"/\\\"}",
  "sizeBytes": ${archive_bytes},
  "databasesCount": ${#dbs[@]},
  "filesCount": ${files_count},
  "integrity": "ok"
}
EOF
    fi
    chmod 0600 "${meta_tmp}"
    mv -f "${meta_tmp}" "${HUB_DIR}/data/last-backup.json"
  fi

  # 7. Optional retention pruning
  if [[ "${KEEP_COUNT}" =~ ^[0-9]+$ && "${KEEP_COUNT}" -gt 0 ]]; then
    local old_archives=()
    while IFS= read -r line; do
      [[ -n "$line" ]] && old_archives+=("$line")
    done < <(ls -1t "${out_dir}"/chattering-backup-*.tar.gz 2>/dev/null | tail -n +"$((KEEP_COUNT + 1))" || true)
    for old in "${old_archives[@]}"; do
      log "Pruning old backup: ${old}"
      rm -f "$old"
    done
  fi

  log "Backup complete: ${archive_path} (${archive_bytes} bytes, ${files_count} files, ${#dbs[@]} SQLite DB(s), integrity=ok)"
}

# Pre-extraction Tar-Slip & Symlink/Special-File Guard:
# Inspect archive entries BEFORE invoking `tar -x` so an untrusted archive
# cannot write outside $stage via `../`, absolute paths, symlinks, hardlinks,
# or device nodes.
validate_tar_archive() {
  local archive="$1"
  local line
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    local mode="${line%% *}"
    local ftype="${mode:0:1}"
    case "$ftype" in
      -|d) ;;
      *) die "Unsafe tar entry type '${ftype}' rejected (only regular files and directories are allowed): ${line}" ;;
    esac
  done < <(tar -tzvf "$archive")

  local entry
  while IFS= read -r entry; do
    [[ -n "$entry" ]] || continue
    case "$entry" in
      /*|..|../*|*/..|*/../*) die "Unsafe tar path rejected: ${entry}" ;;
    esac
  done < <(tar -tzf "$archive")
}

verify_extracted_dir() {
  local dir="$1"
  # 0. Reject ANY symlink, FIFO, socket, or device node inside extracted tree
  local bad_entries
  bad_entries="$(find "${dir}" \( -type l -o \( ! -type f -a ! -type d \) \) -print 2>/dev/null || true)"
  if [[ -n "$bad_entries" ]]; then
    die "Archive contains disallowed symlink or special file: ${bad_entries}"
  fi

  [[ -f "${dir}/backup-manifest.json" && ! -L "${dir}/backup-manifest.json" ]] || die "Archive is missing backup-manifest.json"
  [[ -f "${dir}/SHA256SUMS" && ! -L "${dir}/SHA256SUMS" ]] || die "Archive is missing SHA256SUMS"

  # 1. Verify every file checksum
  local checked=0
  declare -A verified_files=()
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    local expected="${line%%  *}"
    local rel="${line#*  }"
    # Guard against path traversal entries in untrusted archives
    case "$rel" in
      /*|*../*|../*|..|*/..) die "Unsafe path in SHA256SUMS: ${rel}" ;;
    esac
    [[ -f "${dir}/${rel}" && ! -L "${dir}/${rel}" ]] || die "Missing or non-regular file listed in SHA256SUMS: ${rel}"
    local actual
    actual="$(hash_file "${dir}/${rel}")"
    [[ "$actual" == "$expected" ]] || die "Checksum mismatch for ${rel} (expected ${expected}, got ${actual})"
    verified_files["${rel#./}"]=1
    checked=$((checked + 1))
  done < "${dir}/SHA256SUMS"

  # Ensure no unverified extra files were smuggled inside config/, data/, or notes/
  for scope in config data notes; do
    [[ -d "${dir}/${scope}" ]] || continue
    while IFS= read -r -d '' f; do
      local rel="${f#"${dir}/"}"
      if [[ -z "${verified_files[$rel]:-}" ]]; then
        die "Unverified extra file present in archive: ${rel}"
      fi
    done < <(find "${dir}/${scope}" -type f -print0)
  done

  # 2. Run PRAGMA integrity_check on every SQLite database in archive
  local db_checked=0
  while IFS= read -r -d '' f; do
    sqlite_integrity_check "$f"
    db_checked=$((db_checked + 1))
  done < <(find "${dir}" -type f \( -name '*.db' -o -name '*.sqlite' \) -print0)

  log "Verified archive: ${checked} file checksum(s) OK, ${db_checked} SQLite DB integrity check(s) OK."
}

cmd_verify() {
  local archive="${1:-}"
  [[ -n "$archive" ]] || die "verify requires an archive path"
  [[ -f "$archive" ]] || die "Archive not found: ${archive}"

  validate_tar_archive "$archive"

  local stage
  stage="$(mktemp -d)"
  chmod 0700 "$stage"
  trap 'rm -rf "${stage:-}"' EXIT

  tar --no-same-owner --no-same-permissions -xzf "$archive" -C "$stage"
  verify_extracted_dir "$stage"
}

cmd_restore() {
  local archive="${1:-}"
  [[ -n "$archive" ]] || die "restore requires an archive path"
  [[ -f "$archive" ]] || die "Archive not found: ${archive}"

  validate_tar_archive "$archive"

  local stage
  stage="$(mktemp -d)"
  chmod 0700 "$stage"
  trap 'rm -rf "${stage:-}"' EXIT

  log "Extracting and verifying ${archive}..."
  tar --no-same-owner --no-same-permissions -xzf "$archive" -C "$stage"
  verify_extracted_dir "$stage"

  local restore_scopes=()
  for scope in config data notes; do
    [[ -d "${stage}/${scope}" ]] && restore_scopes+=("$scope")
  done
  [[ ${#restore_scopes[@]} -gt 0 ]] || die "Archive contains none of config/, data/, or notes/"

  # Check whether target already has non-empty state
  local target_has_data="0"
  for scope in "${restore_scopes[@]}"; do
    if [[ -d "${HUB_DIR}/${scope}" ]] && [[ -n "$(ls -A "${HUB_DIR}/${scope}" 2>/dev/null || true)" ]]; then
      target_has_data="1"
    fi
  done

  if [[ "$DRY_RUN" == "1" ]]; then
    log "[dry-run] Archive verified OK: ${archive}"
    log "[dry-run] Target hub dir: ${HUB_DIR} (non-empty=${target_has_data})"
    log "[dry-run] Would restore scopes: ${restore_scopes[*]}"
    if [[ "$target_has_data" == "1" && "$FORCE" != "1" ]]; then
      log "[dry-run] Note: target is non-empty; pass --force on actual restore (creates .pre-restore snapshot)."
    fi
    return 0
  fi

  if [[ "$target_has_data" == "1" && "$FORCE" != "1" ]]; then
    die "Target ${HUB_DIR} already contains hub state. Stop chattering.service and re-run with --force (a .pre-restore safety snapshot will be saved automatically)."
  fi

  mkdir -p "${HUB_DIR}"
  local ts
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  local pre_dir="${HUB_DIR}/.pre-restore-${ts}"

  if [[ "$target_has_data" == "1" ]]; then
    log "Saving pre-restore safety snapshot to ${pre_dir}..."
    mkdir -p "${pre_dir}"
    chmod 0700 "${pre_dir}"
    for scope in "${restore_scopes[@]}"; do
      if [[ -d "${HUB_DIR}/${scope}" ]]; then
        mv "${HUB_DIR}/${scope}" "${pre_dir}/${scope}"
      fi
    done
  fi

  for scope in "${restore_scopes[@]}"; do
    mkdir -p "${HUB_DIR}/${scope}"
    chmod 0700 "${HUB_DIR}/${scope}"
    cp -a "${stage}/${scope}/." "${HUB_DIR}/${scope}/"
    # Ensure no stale WAL/SHM sidecars exist beside restored SQLite databases
    find "${HUB_DIR}/${scope}" -type f \( -name '*.db-wal' -o -name '*.db-shm' -o -name '*.sqlite-wal' -o -name '*.sqlite-shm' \) -delete
  done

  # Enforce strict 0600 permissions on sensitive hub files (including Wave-2 vaults & stores)
  for secret_name in users.json settings.json install-key.json lan-token audit-log.jsonl secrets.enc.json ai-services-secrets.json ai-services.key vault.key providers.enc.json tool-creds.enc.json connector-secrets.enc.json share-secret remote-nodes.json spend.db team-signals.db; do
    while IFS= read -r -d '' sf; do
      chmod 0600 "$sf"
    done < <(find "${HUB_DIR}" -maxdepth 4 -type f -name "${secret_name}" -print0 2>/dev/null)
  done

  # Post-restore integrity verification on restored SQLite DBs
  while IFS= read -r -d '' f; do
    sqlite_integrity_check "$f"
  done < <(find "${HUB_DIR}" -maxdepth 4 -type f \( -name '*.db' -o -name '*.sqlite' \) -print0 2>/dev/null)

  log "Restore complete into ${HUB_DIR} (scopes: ${restore_scopes[*]})."
  if [[ -d "${pre_dir}" ]]; then
    log "Previous state preserved at ${pre_dir} for rollback."
  fi
}

SUBCMD="${1:-help}"
shift || true

ARCHIVE_ARG=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --hub-dir) HUB_DIR="${2:?missing value for --hub-dir}"; shift 2 ;;
    --out) OUT_TARGET="${2:?missing value for --out}"; shift 2 ;;
    --keep) KEEP_COUNT="${2:?missing value for --keep}"; shift 2 ;;
    --dry-run) DRY_RUN="1"; shift ;;
    --force) FORCE="1"; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) die "Unknown option: $1" ;;
    *)
      if [[ -z "$ARCHIVE_ARG" ]]; then
        ARCHIVE_ARG="$1"
        shift
      else
        die "Unexpected argument: $1"
      fi
      ;;
  esac
done

case "$SUBCMD" in
  backup) cmd_backup ;;
  verify) cmd_verify "$ARCHIVE_ARG" ;;
  restore) cmd_restore "$ARCHIVE_ARG" ;;
  help|-h|--help) usage ;;
  *) die "Unknown command: ${SUBCMD} (use backup, verify, or restore)" ;;
esac
