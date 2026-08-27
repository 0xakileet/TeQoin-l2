#!/usr/bin/env bash
set -Eeuo pipefail

# Idempotent runtime-host provisioning. This installs operations tooling only;
# application and client builds must be produced on the build host and installed
# later as immutable, checksummed artifacts.

readonly DEPLOY_USER="${TEQOIN_DEPLOY_USER:-teqoin-deploy}"
readonly SERVICE_USER="${TEQOIN_SERVICE_USER:-teqoin}"
readonly SSH_PUBLIC_KEY_FILE="${TEQOIN_OPERATOR_PUBLIC_KEY_FILE:-/root/.ssh/authorized_keys}"

die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

require_host() {
  [[ ${EUID} -eq 0 ]] || die "run as root"
  # shellcheck disable=SC1091
  source /etc/os-release
  [[ "${ID}" == "ubuntu" && "${VERSION_ID}" == "24.04" ]] \
    || die "expected Ubuntu 24.04 LTS, found ${ID} ${VERSION_ID}"
  [[ -f /etc/teqoin-install-layout ]] \
    || die "reviewed rescue installation marker is missing"
  [[ -s "${SSH_PUBLIC_KEY_FILE}" ]] || die "operator SSH public key is missing"
}

require_separate_filesystems() {
  local root_source path source
  root_source="$(findmnt -n -o SOURCE /)"
  for path in /var/lib/docker /srv/teqoin/l2-geth /srv/teqoin/postgres /srv/teqoin/artifacts /var/log; do
    mountpoint -q "${path}" || die "required mount is absent: ${path}"
    source="$(findmnt -n -o SOURCE "${path}")"
    [[ "${source}" != "${root_source}" ]] || die "${path} still shares the root filesystem"
  done
  (( $(vgs --noheadings --units g --nosuffix -o vg_free vg0 | xargs | cut -d. -f1) >= 250 )) \
    || die "LVM emergency reserve is below 250 GiB"
}

install_packages() {
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y --no-install-recommends \
    age auditd autossh ca-certificates chrony curl docker-compose-v2 docker.io \
    fail2ban git gnupg jq lvm2 lz4 mdadm needrestart nftables nvme-cli \
    openssl postgresql-client prometheus-node-exporter redis-tools rsync \
    shellcheck smartmontools unattended-upgrades zstd
  apt-get clean
}

create_identities_and_paths() {
  if ! id "${DEPLOY_USER}" >/dev/null 2>&1; then
    useradd --create-home --shell /bin/bash "${DEPLOY_USER}"
  fi
  if ! id "${SERVICE_USER}" >/dev/null 2>&1; then
    useradd --system --home-dir /srv/teqoin --shell /usr/sbin/nologin "${SERVICE_USER}"
  fi
  usermod -aG sudo,docker "${DEPLOY_USER}"
  install -d -m 0700 -o "${DEPLOY_USER}" -g "${DEPLOY_USER}" "/home/${DEPLOY_USER}/.ssh"
  install -m 0600 -o "${DEPLOY_USER}" -g "${DEPLOY_USER}" \
    "${SSH_PUBLIC_KEY_FILE}" "/home/${DEPLOY_USER}/.ssh/authorized_keys"
  printf '%s ALL=(ALL:ALL) NOPASSWD: ALL\n' "${DEPLOY_USER}" \
    >"/etc/sudoers.d/${DEPLOY_USER}"
  chmod 0440 "/etc/sudoers.d/${DEPLOY_USER}"
  visudo -cf "/etc/sudoers.d/${DEPLOY_USER}" >/dev/null

  install -d -m 0750 -o "${SERVICE_USER}" -g "${SERVICE_USER}" \
    /srv/teqoin/l2-geth/chaindata \
    /srv/teqoin/postgres/data \
    /srv/teqoin/postgres/backups \
    /srv/teqoin/artifacts/releases \
    /srv/teqoin/artifacts/checkpoints \
    /srv/teqoin/artifacts/manifests
  install -d -m 0750 -o root -g "${DEPLOY_USER}" /opt/teqoin /opt/teqoin/bin /opt/teqoin/releases
  install -d -m 0700 -o root -g root /etc/teqoin /etc/teqoin/secrets
}

configure_docker() {
  install -d -m 0755 /etc/docker
  cat >/etc/docker/daemon.json <<'EOF'
{
  "data-root": "/var/lib/docker",
  "live-restore": true,
  "log-driver": "json-file",
  "log-opts": {
    "max-size": "20m",
    "max-file": "5"
  },
  "userland-proxy": false
}
EOF
  systemctl enable --now docker
  docker info >/dev/null
}

configure_host_guards() {
  cat >/etc/sysctl.d/90-teqoin-staging.conf <<'EOF'
fs.file-max = 2097152
net.core.somaxconn = 4096
vm.max_map_count = 1048576
vm.swappiness = 1
vm.dirty_background_ratio = 5
vm.dirty_ratio = 15
EOF
  sysctl --system >/dev/null

  install -d -m 0755 /etc/systemd/journald.conf.d
  cat >/etc/systemd/journald.conf.d/90-teqoin-limits.conf <<'EOF'
[Journal]
SystemMaxUse=4G
SystemKeepFree=8G
SystemMaxFileSize=256M
MaxRetentionSec=14day
Compress=yes
EOF
  systemctl restart systemd-journald

  cat >/etc/ssh/sshd_config.d/90-teqoin-staging.conf <<EOF
PasswordAuthentication no
KbdInteractiveAuthentication no
ChallengeResponseAuthentication no
PermitEmptyPasswords no
PermitRootLogin prohibit-password
PubkeyAuthentication yes
AllowUsers root ${DEPLOY_USER}
X11Forwarding no
AllowAgentForwarding no
PermitTunnel no
MaxAuthTries 3
LoginGraceTime 30
ClientAliveInterval 300
ClientAliveCountMax 2
EOF
  sshd -t
  systemctl reload ssh

  cat >/etc/nftables.conf <<'EOF'
#!/usr/sbin/nft -f
flush ruleset
table inet filter {
  chain input {
    type filter hook input priority 0; policy drop;
    iifname "lo" accept
    ct state established,related accept
    ct state invalid drop
    ip protocol icmp accept
    ip6 nexthdr ipv6-icmp accept
    tcp dport 22 ct state new limit rate 30/minute accept
  }
}
EOF
  systemctl enable --now nftables

  cat >/usr/local/sbin/teqoin-docker-ingress-guard <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail

public_interface="$(ip -4 route show default | awk 'NR == 1 {print $5}')"
[[ -n "${public_interface}" ]] || {
  printf 'Cannot determine the public interface.\n' >&2
  exit 1
}

# Docker-published ports traverse FORWARD rather than the host input chain.
# Keep them unreachable from the public NIC even if a compose file accidentally
# publishes on 0.0.0.0. Private overlay interfaces can be allowed separately.
for firewall in iptables ip6tables; do
  "${firewall}" -N DOCKER-USER 2>/dev/null || true
  "${firewall}" -F DOCKER-USER
  "${firewall}" -A DOCKER-USER -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
  "${firewall}" -A DOCKER-USER -i "${public_interface}" -j DROP
  "${firewall}" -A DOCKER-USER -j RETURN
done
EOF
  chmod 0755 /usr/local/sbin/teqoin-docker-ingress-guard
  install -d -m 0755 /etc/systemd/system/docker.service.d
  cat >/etc/systemd/system/docker.service.d/20-teqoin-ingress-guard.conf <<'EOF'
[Service]
ExecStartPost=/usr/local/sbin/teqoin-docker-ingress-guard
EOF

  # nftables loads a clean host policy; rebuild Docker's private forwarding
  # chains and then install the public-ingress guard.
  systemctl daemon-reload
  systemctl restart docker

  cat >/etc/default/prometheus-node-exporter <<'EOF'
ARGS="--web.listen-address=127.0.0.1:9100"
EOF
  systemctl enable --now fail2ban auditd chrony prometheus-node-exporter smartmontools
  systemctl restart prometheus-node-exporter
}

configure_disk_guard() {
  cat >/usr/local/sbin/teqoin-disk-guard <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
status=0
for mount in / /var/lib/docker /srv/teqoin/l2-geth /srv/teqoin/postgres /srv/teqoin/artifacts /var/log; do
  used="$(df -P "$mount" | awk 'NR==2 {gsub(/%/, "", $5); print $5}')"
  logger -t teqoin-disk-guard "mount=${mount} used_percent=${used}"
  if (( used >= 95 )); then
    logger -p auth.crit -t teqoin-disk-guard "CRITICAL mount=${mount} used_percent=${used}"
    status=2
  elif (( used >= 90 )); then
    logger -p auth.alert -t teqoin-disk-guard "ALERT mount=${mount} used_percent=${used}"
    status=1
  elif (( used >= 80 )); then
    logger -p auth.warning -t teqoin-disk-guard "WARNING mount=${mount} used_percent=${used}"
  elif (( used >= 70 )); then
    logger -p auth.notice -t teqoin-disk-guard "NOTICE mount=${mount} used_percent=${used}"
  fi
done
exit "$status"
EOF
  chmod 0755 /usr/local/sbin/teqoin-disk-guard
  cat >/etc/systemd/system/teqoin-disk-guard.service <<'EOF'
[Unit]
Description=TeQoin staging filesystem high-water guard

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/teqoin-disk-guard
EOF
  cat >/etc/systemd/system/teqoin-disk-guard.timer <<'EOF'
[Unit]
Description=Run TeQoin staging filesystem guard every minute

[Timer]
OnBootSec=2min
OnUnitActiveSec=1min
AccuracySec=10s
Persistent=true

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable --now teqoin-disk-guard.timer
  /usr/local/sbin/teqoin-disk-guard
}

main() {
  require_host
  require_separate_filesystems
  install_packages
  create_identities_and_paths
  configure_docker
  configure_host_guards
  configure_disk_guard
  printf 'TeQoin staging host provisioning completed.\n'
}

main "$@"
