#!/usr/bin/env bash
set -Eeuo pipefail

# Final safety gate between installimage and the first boot. This script is
# deliberately non-destructive: it verifies the installed image, preserves the
# reviewed staging key, and disables password authentication before reboot.

readonly TARGET="${TEQOIN_INSTALL_TARGET:-/mnt}"
readonly EXPECTED_KEY_FINGERPRINT="${TEQOIN_STAGING_KEY_FINGERPRINT:-SHA256:PWm7Hk+G9razRTmxY0UbpJjGPjFhVniAxOkEqgQp9CI}"
mounted_dev=0

cleanup() {
  if (( mounted_dev == 1 )); then
    umount -R "${TARGET}/dev" >/dev/null 2>&1 || true
  fi
}

trap cleanup EXIT

die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

[[ ${EUID} -eq 0 ]] || die "run as root"
[[ -f "${TARGET}/etc/teqoin-install-layout" ]] || die "staging layout marker is missing"
grep -qx 'teqoin-staging-layout-v1' "${TARGET}/etc/teqoin-install-layout" \
  || die "unexpected staging layout version"
grep -Eq '^VERSION_ID="24\.04"$' "${TARGET}/etc/os-release" \
  || die "installed OS is not Ubuntu 24.04"
[[ -s /root/.ssh/authorized_keys ]] || die "Rescue authorized_keys is missing"

install -d -m 0700 "${TARGET}/root/.ssh"
install -m 0600 /root/.ssh/authorized_keys "${TARGET}/root/.ssh/authorized_keys"

actual_fingerprint="$(ssh-keygen -lf "${TARGET}/root/.ssh/authorized_keys" | awk '{print $2}')"
[[ "${actual_fingerprint}" == "${EXPECTED_KEY_FINGERPRINT}" ]] \
  || die "installed SSH key fingerprint does not match the reviewed key"

install -d -m 0755 "${TARGET}/etc/ssh/sshd_config.d"
cat >"${TARGET}/etc/ssh/sshd_config.d/10-teqoin-bootstrap.conf" <<'EOF'
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
X11Forwarding no
AllowAgentForwarding no
PermitTunnel no
EOF
chmod 0644 "${TARGET}/etc/ssh/sshd_config.d/10-teqoin-bootstrap.conf"

mkdir -p "${TARGET}/run/sshd"
if ! mountpoint -q "${TARGET}/dev"; then
  mount --rbind /dev "${TARGET}/dev"
  mount --make-rslave "${TARGET}/dev"
  mounted_dev=1
fi
chroot "${TARGET}" /usr/sbin/sshd -t

effective_config="$(chroot "${TARGET}" /usr/sbin/sshd -T 2>/dev/null)"
grep -qx 'passwordauthentication no' <<<"${effective_config}" \
  || die "effective SSH config still permits password authentication"
grep -qx 'kbdinteractiveauthentication no' <<<"${effective_config}" \
  || die "effective SSH config still permits keyboard-interactive authentication"
grep -qx 'permitrootlogin without-password' <<<"${effective_config}" \
  || grep -qx 'permitrootlogin prohibit-password' <<<"${effective_config}" \
  || die "effective SSH config does not restrict root to public-key login"

for mount_path in /var/lib/docker /srv/teqoin/l2-geth /srv/teqoin/postgres /srv/teqoin/artifacts /var/log; do
  grep -Eq "[[:space:]]${mount_path}[[:space:]]+ext4[[:space:]]" "${TARGET}/etc/fstab" \
    || die "missing dedicated filesystem in fstab: ${mount_path}"
done

free_gib="$(vgs --noheadings --units g --nosuffix -o vg_free vg0 | xargs | cut -d. -f1)"
(( free_gib >= 250 )) || die "LVM reserve is below 250 GiB"

sync
printf 'Installed image finalized safely.\n'
printf 'OS: Ubuntu 24.04 LTS\n'
printf 'SSH key: %s\n' "${actual_fingerprint}"
printf 'LVM free reserve: %s GiB\n' "${free_gib}"
printf 'Password login: disabled\n'
