#!/usr/bin/env bash
set -Eeuo pipefail

failures=0

pass() { printf 'PASS  %s\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*" >&2; failures=$((failures + 1)); }

check_os() {
  # shellcheck disable=SC1091
  source /etc/os-release
  if [[ "${ID}" == ubuntu && "${VERSION_ID}" == 24.04 ]]; then
    pass "Ubuntu 24.04 LTS"
  else
    fail "unexpected OS ${ID} ${VERSION_ID}"
  fi
}

check_storage() {
  local root_source path source
  root_source="$(findmnt -n -o SOURCE /)"
  for path in /var/lib/docker /srv/teqoin/l2-geth /srv/teqoin/postgres /srv/teqoin/artifacts /var/log; do
    if ! mountpoint -q "${path}"; then
      fail "missing mount ${path}"
      continue
    fi
    source="$(findmnt -n -o SOURCE "${path}")"
    if [[ "${source}" != "${root_source}" ]]; then
      pass "separate filesystem ${path} (${source})"
    else
      fail "${path} shares root filesystem"
    fi
  done
  local reserve
  reserve="$(vgs --noheadings --units g --nosuffix -o vg_free vg0 | xargs | cut -d. -f1)"
  if (( reserve >= 250 )); then
    pass "LVM reserve ${reserve} GiB"
  else
    fail "LVM reserve ${reserve} GiB"
  fi
  if grep -q '\[UU\]' /proc/mdstat; then
    pass "RAID1 members healthy"
  else
    fail "RAID1 is degraded"
  fi
}

check_services() {
  local service
  for service in docker nftables fail2ban auditd chrony prometheus-node-exporter smartmontools teqoin-disk-guard.timer; do
    if systemctl is-active --quiet "${service}"; then
      pass "service active: ${service}"
    else
      fail "service inactive: ${service}"
    fi
  done
  if docker info >/dev/null 2>&1; then
    pass "Docker runtime healthy"
  else
    fail "Docker runtime unhealthy"
  fi
}

check_security() {
  local ruleset public_interface
  if sshd -t; then
    pass "sshd configuration valid"
  else
    fail "sshd configuration invalid"
  fi
  ruleset="$(nft list ruleset 2>/dev/null)"
  if grep -Eq 'type filter hook input[^;]*; policy drop;' <<<"${ruleset}"; then
    pass "default-deny firewall loaded"
  else
    fail "default-deny firewall absent"
  fi
  public_interface="$(ip -4 route show default | awk 'NR == 1 {print $5}')"
  if [[ -n "${public_interface}" ]] \
    && iptables -C DOCKER-USER -i "${public_interface}" -j DROP 2>/dev/null \
    && ip6tables -C DOCKER-USER -i "${public_interface}" -j DROP 2>/dev/null; then
    pass "Docker public-ingress guard loaded (${public_interface})"
  else
    fail "Docker public-ingress guard absent"
  fi
  if grep -q '"max-size": "20m"' /etc/docker/daemon.json; then
    pass "Docker log rotation configured"
  else
    fail "Docker log rotation absent"
  fi
  if grep -q '^PasswordAuthentication no' /etc/ssh/sshd_config.d/90-teqoin-staging.conf; then
    pass "SSH password authentication disabled"
  else
    fail "SSH password authentication not disabled"
  fi

  local public_listeners
  public_listeners="$(ss -H -lntup | awk '$5 !~ /^(127\.0\.0\.|\[::1\]:)/ && $5 !~ /:22$/ {print}')"
  if [[ -z "${public_listeners}" ]]; then
    pass "no public listener except SSH"
  else
    fail "unexpected public listeners"
    printf '%s\n' "${public_listeners}" >&2
  fi

  local public_container_ports
  public_container_ports="$(docker ps --format '{{.Names}} {{.Ports}}' \
    | grep -E '(^|, | )0\.0\.0\.0:|(^|, | )\[::\]:' || true)"
  if [[ -z "${public_container_ports}" ]]; then
    pass "no publicly published container ports"
  else
    fail "publicly published container ports found"
    printf '%s\n' "${public_container_ports}" >&2
  fi
}

main() {
  [[ ${EUID} -eq 0 ]] || { printf 'run as root\n' >&2; exit 1; }
  check_os
  check_storage
  check_services
  check_security
  (( failures == 0 )) || exit 1
  printf 'Host verification passed.\n'
}

main "$@"
