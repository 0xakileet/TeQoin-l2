#!/usr/bin/env bash
set -Eeuo pipefail

readonly REPOSITORY_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
readonly ARCHIVE_ROOT="$REPOSITORY_ROOT/ops/cold-archives"
readonly RECEIPT_ROOT="$REPOSITORY_ROOT/ops/archive-transfer-receipts"

usage() {
  cat <<'EOF'
Usage:
  transfer-cold-archives-to-storage-box.sh [--dry-run] USER@HOST:/absolute/path

Optional environment:
  STORAGE_BOX_SSH_KEY=/root/.ssh/storage-box

The command copies and remotely verifies both cold archives. It never deletes
local files. Strict host-key checking and non-interactive authentication are
mandatory.
EOF
}

DRY_RUN=0
if [[ "${1:-}" == '--dry-run' ]]; then
  DRY_RUN=1
  shift
fi
if [[ $# -ne 1 ]]; then
  usage >&2
  exit 64
fi

readonly DESTINATION="$1"
if [[ ! "$DESTINATION" =~ ^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:/[A-Za-z0-9._/-]+$ ]]; then
  printf 'Destination must be USER@HOST:/absolute/path using safe characters\n' >&2
  exit 64
fi
if [[ "$DESTINATION" == *'/../'* || "$DESTINATION" == *'/..' ]]; then
  printf 'Destination must not contain parent-directory traversal\n' >&2
  exit 64
fi

readonly REMOTE_HOST="${DESTINATION%%:*}"
readonly REMOTE_BASE="${DESTINATION#*:}"
readonly SSH_KEY="${STORAGE_BOX_SSH_KEY:-}"

for command_name in rsync sha256sum ssh tar zstd; do
  command -v "$command_name" >/dev/null || {
    printf 'Missing required command: %s\n' "$command_name" >&2
    exit 69
  }
done

SSH_OPTIONS=(
  -o BatchMode=yes
  -o IdentitiesOnly=yes
  -o StrictHostKeyChecking=yes
  -o ConnectTimeout=15
)
RSYNC_RSH='ssh -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15'
if [[ -n "$SSH_KEY" ]]; then
  [[ "$SSH_KEY" =~ ^/[A-Za-z0-9._/-]+$ && -f "$SSH_KEY" ]] || {
    printf 'STORAGE_BOX_SSH_KEY must be an existing absolute path\n' >&2
    exit 64
  }
  SSH_OPTIONS+=( -i "$SSH_KEY" )
  RSYNC_RSH+=" -i $SSH_KEY"
fi

readonly SEPOLIA_DIR="$ARCHIVE_ROOT/sepolia-logs-20260824T185058Z"
readonly L2_DIR="$ARCHIVE_ROOT/l2-recovery-20260610"
readonly SEPOLIA_HASH='3f4d6e82c3435b031959aca32a97c6a831cc7d1cb017e7028193c36add90b726'
readonly L2_HASH='be3871833674f1cb69e81412f0687fb15d0413af974a669a1990b9e02749bbad'

for required_path in \
  "$SEPOLIA_DIR/logs.csv.zst" \
  "$SEPOLIA_DIR/logs.row-count" \
  "$SEPOLIA_DIR/manifest.txt" \
  "$L2_DIR/teqoin-archive.tar.zst" \
  "$L2_DIR/archive-files.txt" \
  "$L2_DIR/archive-members-all.txt" \
  "$L2_DIR/source-files.txt" \
  "$L2_DIR/source-summary.txt"; do
  [[ -f "$required_path" ]] || {
    printf 'Required archive file is missing: %s\n' "$required_path" >&2
    exit 66
  }
done

printf 'Destination: %s\n' "$DESTINATION"
printf 'Sepolia archive: %s bytes\n' "$(stat -c %s "$SEPOLIA_DIR/logs.csv.zst")"
printf 'L2 archive: %s bytes\n' "$(stat -c %s "$L2_DIR/teqoin-archive.tar.zst")"
printf 'Deletion policy: local source deletion is not implemented by this script\n'

if [[ "$DRY_RUN" -eq 1 ]]; then
  printf 'Dry run complete; no network connection or file mutation performed\n'
  exit 0
fi

printf '%s  %s\n' "$SEPOLIA_HASH" "$SEPOLIA_DIR/logs.csv.zst" | sha256sum -c -
printf '%s  %s\n' "$L2_HASH" "$L2_DIR/teqoin-archive.tar.zst" | sha256sum -c -

(
  cd "$SEPOLIA_DIR"
  sha256sum logs.csv.zst logs.row-count manifest.txt export.status > SHA256SUMS.portable
)
(
  cd "$L2_DIR"
  sha256sum teqoin-archive.tar.zst archive-files.txt archive-members-all.txt \
    source-files.txt source-summary.txt > SHA256SUMS.portable
)

ssh "${SSH_OPTIONS[@]}" "$REMOTE_HOST" mkdir -p \
  "$REMOTE_BASE/$(basename "$SEPOLIA_DIR")" \
  "$REMOTE_BASE/$(basename "$L2_DIR")"

for archive_dir in "$SEPOLIA_DIR" "$L2_DIR"; do
  rsync --archive --partial --append-verify --human-readable --info=progress2 \
    --protect-args -e "$RSYNC_RSH" \
    "$archive_dir/" "$REMOTE_HOST:$REMOTE_BASE/$(basename "$archive_dir")/"
done

mkdir -p "$RECEIPT_ROOT"
readonly RECEIPT="$RECEIPT_ROOT/$(date -u +%Y%m%dT%H%M%SZ).txt"
{
  printf 'completed_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'destination=%s\n' "$DESTINATION"
  printf 'source_host=%s\n' "$(hostname -f 2>/dev/null || hostname)"
  printf '\n[sepolia]\n'
  ssh "${SSH_OPTIONS[@]}" "$REMOTE_HOST" bash -s -- \
    "$REMOTE_BASE/$(basename "$SEPOLIA_DIR")" <<'REMOTE_SEPOLIA'
set -Eeuo pipefail
cd "$1"
sha256sum -c SHA256SUMS.portable
zstd --test logs.csv.zst
REMOTE_SEPOLIA
  printf '\n[l2-recovery]\n'
  ssh "${SSH_OPTIONS[@]}" "$REMOTE_HOST" bash -s -- \
    "$REMOTE_BASE/$(basename "$L2_DIR")" <<'REMOTE_L2'
set -Eeuo pipefail
cd "$1"
sha256sum -c SHA256SUMS.portable
zstd --test teqoin-archive.tar.zst
zstd --decompress --stdout teqoin-archive.tar.zst | tar --list --file=- >/dev/null
REMOTE_L2
} | tee "$RECEIPT"

chmod 0640 "$RECEIPT"
printf 'Remote verification complete. Receipt: %s\n' "$RECEIPT"
printf 'Local archives were retained. Delete only under a separate approved step.\n'
