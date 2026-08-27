#!/usr/bin/env bash
set -Eeuo pipefail

# Destructive, rescue-only installer for the private testnet-2 staging host.
# It intentionally leaves free space in the LVM volume group as an emergency
# reserve and gives Docker, L2 chaindata, Postgres, and release artifacts
# independent filesystems.

readonly EXPECTED_CONFIRMATION="WIPE_65.21.25.105_FOR_TEQOIN_STAGING"
readonly HOSTNAME_VALUE="${TEQOIN_STAGING_HOSTNAME:-teqoin-staging-01}"
readonly DRIVE1="${TEQOIN_INSTALL_DRIVE1:-/dev/nvme0n1}"
readonly DRIVE2="${TEQOIN_INSTALL_DRIVE2:-/dev/nvme1n1}"
readonly EXPECTED_SERIALS="${TEQOIN_EXPECTED_DRIVE_SERIALS:-S64GNG0TB00534 S64GNG0TB00537}"
readonly AUTOINSTALL_CONFIG="/autosetup"
readonly INSTALL_LOG="/root/teqoin-staging-installimage.log"
INSTALLIMAGE_BIN="${TEQOIN_INSTALLIMAGE_BIN:-$(command -v installimage 2>/dev/null || true)}"
if [[ -z "${INSTALLIMAGE_BIN}" && -x /root/.oldroot/nfs/install/installimage ]]; then
  INSTALLIMAGE_BIN=/root/.oldroot/nfs/install/installimage
fi
readonly INSTALLIMAGE_BIN

die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

require_rescue_environment() {
  [[ ${EUID} -eq 0 ]] || die "run as root"
  [[ "${TEQOIN_CONFIRM_WIPE:-}" == "${EXPECTED_CONFIRMATION}" ]] \
    || die "set TEQOIN_CONFIRM_WIPE=${EXPECTED_CONFIRMATION}"
  [[ -n "${INSTALLIMAGE_BIN}" && -x "${INSTALLIMAGE_BIN}" ]] \
    || die "Hetzner installimage is unavailable; boot the official Rescue System first"
  [[ -d /root/.oldroot || -d /root/images ]] \
    || die "the host does not look like the Hetzner Rescue System"
  [[ -s /root/.ssh/authorized_keys ]] \
    || die "the Rescue System has no SSH public key to preserve"
}

verify_drives() {
  local drive serial actual_serials
  for drive in "${DRIVE1}" "${DRIVE2}"; do
    [[ -b "${drive}" ]] || die "expected block device is missing: ${drive}"
    [[ "$(lsblk -dn -o TYPE "${drive}" | tr -d ' ')" == "disk" ]] \
      || die "not a whole disk: ${drive}"
    (( $(blockdev --getsize64 "${drive}") >= 1900000000000 )) \
      || die "drive is smaller than the reviewed 1.92 TB layout: ${drive}"
  done

  actual_serials="$({
    for drive in "${DRIVE1}" "${DRIVE2}"; do
      serial="$(lsblk -dn -o SERIAL "${drive}" | xargs)"
      [[ -n "${serial}" ]] || die "cannot read drive serial: ${drive}"
      printf '%s\n' "${serial}"
    done
  } | sort | xargs)"
  [[ "${actual_serials}" == "$(tr ' ' '\n' <<<"${EXPECTED_SERIALS}" | sort | xargs)" ]] \
    || die "drive serial set differs from the reviewed staging host"
}

find_ubuntu_image() {
  if [[ -n "${TEQOIN_INSTALL_IMAGE:-}" ]]; then
    [[ -f "${TEQOIN_INSTALL_IMAGE}" ]] || die "TEQOIN_INSTALL_IMAGE does not exist"
    printf '%s\n' "${TEQOIN_INSTALL_IMAGE}"
    return
  fi

  local image
  image="$(find /root/images /root/.oldroot/nfs/install/../images \
    -maxdepth 1 -type f -name 'Ubuntu-2404-noble-amd64-base.tar.zst' \
    2>/dev/null | sort | head -n 1 || true)"
  [[ -n "${image}" ]] || die "Ubuntu 24.04 LTS base image was not found"
  printf '%s\n' "${image}"
}

write_install_config() {
  local image="$1"
  cat >"${AUTOINSTALL_CONFIG}" <<EOF
DRIVE1 ${DRIVE1}
DRIVE2 ${DRIVE2}
SWRAID 1
SWRAIDLEVEL 1
BOOTLOADER grub
HOSTNAME ${HOSTNAME_VALUE}
FORCE_GPT 1
FORCE_SIGN 1
PART /boot/efi esp 256M
PART /boot ext3 1G
PART lvm vg0 all
LV vg0 swap swap swap 32G
LV vg0 root / ext4 80G
LV vg0 docker /var/lib/docker ext4 120G
LV vg0 l2geth /srv/teqoin/l2-geth ext4 700G
LV vg0 postgres /srv/teqoin/postgres ext4 350G
LV vg0 artifacts /srv/teqoin/artifacts ext4 100G
LV vg0 logs /var/log ext4 40G
IMAGE ${image}
EOF
  chmod 0600 "${AUTOINSTALL_CONFIG}"
}

preserve_ssh_key() {
  local target=/mnt
  if ! mountpoint -q "${target}"; then
    mkdir -p "${target}"
    mount /dev/vg0/root "${target}"
  fi
  install -d -m 0700 "${target}/root/.ssh"
  install -m 0600 /root/.ssh/authorized_keys "${target}/root/.ssh/authorized_keys"
  printf '%s\n' "teqoin-staging-layout-v1" >"${target}/etc/teqoin-install-layout"
  sync
}

verify_installed_layout() {
  local target=/mnt
  grep -Eq '/var/lib/docker[[:space:]]+ext4' "${target}/etc/fstab" \
    || die "Docker filesystem is absent from installed fstab"
  grep -Eq '/srv/teqoin/l2-geth[[:space:]]+ext4' "${target}/etc/fstab" \
    || die "L2 filesystem is absent from installed fstab"
  grep -Eq '/srv/teqoin/postgres[[:space:]]+ext4' "${target}/etc/fstab" \
    || die "Postgres filesystem is absent from installed fstab"
  grep -Eq '/srv/teqoin/artifacts[[:space:]]+ext4' "${target}/etc/fstab" \
    || die "artifact filesystem is absent from installed fstab"

  local free_gib
  free_gib="$(vgs --noheadings --units g --nosuffix -o vg_free vg0 | xargs | cut -d. -f1)"
  (( free_gib >= 250 )) || die "LVM emergency reserve is below 250 GiB"
}

main() {
  require_rescue_environment
  verify_drives
  local image
  image="$(find_ubuntu_image)"
  write_install_config "${image}"

  printf 'Installing %s using reviewed staging layout.\n' "${image}"
  printf 'install config sha256: '
  sha256sum "${AUTOINSTALL_CONFIG}" | awk '{print $1}'
  "${INSTALLIMAGE_BIN}" 2>&1 | tee "${INSTALL_LOG}"
  preserve_ssh_key
  verify_installed_layout
  printf 'Installation complete. Review %s, then reboot explicitly.\n' "${INSTALL_LOG}"
}

main "$@"
