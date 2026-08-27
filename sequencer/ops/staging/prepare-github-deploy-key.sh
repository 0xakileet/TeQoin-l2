#!/usr/bin/env bash
set -Eeuo pipefail

readonly DEPLOY_USER="${TEQOIN_DEPLOY_USER:-teqoin-deploy}"
readonly KEY_PATH="/home/${DEPLOY_USER}/.ssh/github_teqoin_staging_readonly"
readonly SSH_DIR="/home/${DEPLOY_USER}/.ssh"
readonly KNOWN_HOSTS_PATH="${SSH_DIR}/known_hosts"
readonly SSH_CONFIG_PATH="${SSH_DIR}/config"
readonly GITHUB_ED25519_KEY='github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'
readonly GITHUB_ED25519_FINGERPRINT='SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU'

[[ ${EUID} -eq 0 ]] || { printf 'run as root\n' >&2; exit 1; }
id "${DEPLOY_USER}" >/dev/null 2>&1 || { printf 'missing deployment user\n' >&2; exit 1; }

install -d -m 0700 -o "${DEPLOY_USER}" -g "${DEPLOY_USER}" "${SSH_DIR}"

if [[ ! -f "${KEY_PATH}" ]]; then
  sudo -u "${DEPLOY_USER}" ssh-keygen -q -t ed25519 \
    -C "teqoin-staging-readonly" -f "${KEY_PATH}" -N ''
fi
[[ -f "${KEY_PATH}.pub" ]] || { printf 'public deploy key is missing\n' >&2; exit 1; }
chmod 0600 "${KEY_PATH}"
chmod 0644 "${KEY_PATH}.pub"
chown "${DEPLOY_USER}:${DEPLOY_USER}" "${KEY_PATH}" "${KEY_PATH}.pub"

# Pin GitHub's published Ed25519 host key instead of trusting ssh-keyscan at
# deployment time. Abort if the embedded key no longer matches the reviewed
# fingerprint.
actual_fingerprint="$({ printf '%s\n' "${GITHUB_ED25519_KEY}" | ssh-keygen -lf -; } | awk '{print $2}')"
if [[ "${actual_fingerprint}" != "${GITHUB_ED25519_FINGERPRINT}" ]]; then
  printf 'embedded GitHub host-key fingerprint mismatch: got %s\n' "${actual_fingerprint}" >&2
  exit 1
fi
printf '%s\n' "${GITHUB_ED25519_KEY}" > "${KNOWN_HOSTS_PATH}"
chmod 0600 "${KNOWN_HOSTS_PATH}"
chown "${DEPLOY_USER}:${DEPLOY_USER}" "${KNOWN_HOSTS_PATH}"

cat > "${SSH_CONFIG_PATH}" <<EOF
Host github.com
  HostName github.com
  User git
  IdentityFile ${KEY_PATH}
  IdentitiesOnly yes
  StrictHostKeyChecking yes
  UserKnownHostsFile ${KNOWN_HOSTS_PATH}
EOF
chmod 0600 "${SSH_CONFIG_PATH}"
chown "${DEPLOY_USER}:${DEPLOY_USER}" "${SSH_CONFIG_PATH}"

printf 'Add this as a read-only deploy key to the private release repository:\n'
cat "${KEY_PATH}.pub"
