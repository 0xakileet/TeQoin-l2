#!/usr/bin/env bash
set -Eeuo pipefail

readonly HOST="${TEQOIN_STAGING_SSH_HOST:-65.21.25.105}"
readonly USER="${TEQOIN_STAGING_SSH_USER:-root}"
readonly KEY="${TEQOIN_STAGING_SSH_KEY:-/root/.ssh/teqoin_staging_ed25519}"
readonly REMOTE="${USER}@${HOST}"
readonly SSH=(ssh -i "${KEY}" -o BatchMode=yes -o StrictHostKeyChecking=yes "${REMOTE}")
readonly SCP=(scp -i "${KEY}" -o BatchMode=yes -o StrictHostKeyChecking=yes)
readonly HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  cat <<'EOF'
Usage: phase4-host-orchestrator.sh <inventory|install-rescue|provision|verify|deploy-key>

inventory       Read-only host inventory.
install-rescue  Copy and run the guarded destructive installer in Hetzner Rescue.
provision       Install and harden runtime dependencies after reinstall.
verify          Run the fail-closed host verification suite.
deploy-key      Generate a repository-scoped read-only deploy key on staging.
EOF
}

copy_and_run() {
  local script="$1"
  shift
  "${SCP[@]}" "${HERE}/${script}" "${REMOTE}:/root/${script}"
  "${SSH[@]}" "chmod 0700 /root/${script} && $* /root/${script}"
}

case "${1:-}" in
  inventory)
    "${SSH[@]}" 'hostnamectl --static; . /etc/os-release; echo "$ID $VERSION_ID"; nproc; free -h; lsblk -e7 -o NAME,SIZE,TYPE,FSTYPE,MOUNTPOINTS,SERIAL; df -hT; ss -lntup'
    ;;
  install-rescue)
    copy_and_run install-from-hetzner-rescue.sh \
      "TEQOIN_CONFIRM_WIPE=WIPE_65.21.25.105_FOR_TEQOIN_STAGING"
    ;;
  provision)
    copy_and_run provision-host.sh env
    ;;
  verify)
    copy_and_run verify-host.sh env
    ;;
  deploy-key)
    copy_and_run prepare-github-deploy-key.sh env
    ;;
  *)
    usage >&2
    exit 2
    ;;
esac
