# Private Testnet-2 Server Preparation

## Scope

Prepare the host now; do not deploy or activate consensus rules yet. Deployment
is step 4 and remains gated by approval of the amended `COMMITMENTS.md` hash,
genesis-active (`N = 0`) regression coverage, a signed staging manifest, and an
approved Helios checkpoint.

Testnet-2 is a clean private staging chain for the candidate protocol. Its
frozen chain ID and network ID are both `420378`; it settles to Sepolia chain
ID `11155111`. The ID had no match in the public EVM chain registry when frozen
on 2026-08-25. This private staging assignment is not a public registry claim.

It must
not reuse testnet-1 databases, signing keys, genesis, chain ID, or mutable Docker
volumes.

## Recommended host

For one consolidated private staging host:

| Resource | Minimum | Recommended |
| --- | ---: | ---: |
| CPU | 16 modern x86_64 cores | 24-32 dedicated cores |
| RAM | 64 GiB | 128 GiB ECC |
| Swap | 16 GiB emergency only | 32 GiB, monitored |
| NVMe | 2 TiB enterprise SSD | 4 TiB usable NVMe with redundancy |
| Network | 1 Gbit/s | 1 Gbit/s committed or better |
| OS | Ubuntu 24.04 LTS | Ubuntu 24.04 LTS, minimal install |

A single host is acceptable for private staging behavior tests, but it is not a
high-availability topology and cannot prove resilience to machine failure.

## Storage layout

Use separate filesystems or LVM logical volumes so one workload cannot consume
all chain storage:

- `/` - 100 GiB
- `/var/lib/docker` - 300 GiB with Docker log rotation
- `/srv/teqoin/l2-geth` - 1.2 TiB
- `/srv/teqoin/sepolia-geth` - 1.0 TiB
- `/srv/teqoin/lighthouse` - 300 GiB
- `/srv/teqoin/postgres` - 700 GiB
- `/srv/teqoin/artifacts` - 200 GiB
- unallocated emergency reserve - at least 10% of the device

Mount database and chain volumes with `noatime`. Do not place Postgres WAL,
Docker logs, L1 data, and L2 data on an unbounded shared root filesystem. Alert
at 70%, 80%, and 90%; fail closed before 95%.

Postgres requires at least 1 GiB shared memory (`shm_size: 1gb` if containerized),
role-level statement/temp-file limits, bounded indexer retention, and tested
backup/restore. Docker uses `json-file` rotation or journald with bounded size.

## Network boundary

- Put the server behind WireGuard, Tailscale, or a dedicated private VLAN.
- Default-deny inbound traffic. SSH is allowed only from the team VPN.
- Disable password and root SSH login; use individual keys and sudo audit logs.
- Do not expose Docker, Postgres, Redis, Engine API, Lighthouse, or Helios.
- Bind L2/L1 RPC and WebSocket endpoints to loopback until an authenticated
  private reverse proxy is ready.
- Keep Engine API/JWT on loopback and use a unique stage-only JWT secret.
- If a team RPC is needed, expose it only on the VPN with method allowlists,
  request/body limits, connection limits, TLS, and logs.

Planned loopback endpoints:

| Component | Endpoint |
| --- | --- |
| TeQoin L2 HTTP / WS / Engine | `127.0.0.1:8545` / `:8546` / `:8551` |
| Sepolia execution RPC | `127.0.0.1:8547` |
| Lighthouse Beacon API | `127.0.0.1:5053` |
| Helios verified RPC | `127.0.0.1:18545` |
| Sequencer health | `127.0.0.1:3000` |
| L2 and L1 indexer APIs | separate loopback ports |
| Postgres / Redis | loopback or private Unix socket only |

## Identity and secrets

The frozen staging chain/network ID is `420378`; do not replace it through an
environment variable and do not reuse testnet-1 chain ID `420377`. Generate
new, stage-only keys for:

- contract deployer;
- sequencer/proposer;
- Blob/batch submitter;
- withdrawal queue relayer;
- withdrawal finalizer;
- L1 fee-oracle updater;
- watcher/challenger;
- guardian and governance test safes.

No key enters Git, Docker images, shell history, or chat. Store deployment and
release-signing secrets in a stage secret manager or deployment-user-owned
files outside all worktrees (`0600` or stricter). Service secrets may use a
dedicated service group only when the consuming service requires it. Record only
public addresses in the deployment manifest. Fund only after role assignment
and cap Sepolia balances to the staging budget.

## Components to install

Pin every component by commit or image digest:

- `teqoin-geth` with Header V5, Codec V3, type-`0x7e`, and Engine envelope;
- Sepolia Geth plus Lighthouse with light-client APIs;
- source-built Helios `0.11.1` at commit
  `204c998a927348e1c000a664f08d5b37b1b0d924`;
- sequencer and Rust `teqoin-core` native module;
- candidate L1/L2 contracts and deployment tooling;
- Postgres, L2 indexer, Sepolia indexer, event gateway, watcher/verifier;
- Prometheus-compatible metrics, host/disk alerts, and centralized logs.

The Helios binary and provenance manifest are ready, but its service must not
start without a signed current checkpoint manifest.

## Deployment gate

Step 4 starts only when all boxes are checked:

- [x] Amended Section 11.6 hash approved and recorded.
- [ ] `N = 0` genesis-active path passes producer, Rust, Geth, and contract tests.
- [x] Unique chain ID/network ID frozen as `420378`.
- [ ] Candidate genesis and replay-registry allocation independently reviewed.
- [ ] Component revisions and container digests frozen in one staging manifest.
- [ ] SystemConfig V4 genesis snapshot and config hash generated.
- [x] Stage-only EOA public addresses frozen; encrypted secrets stored outside Git.
- [ ] Owner and guardian Safe contract addresses deployed and reviewed.
- [ ] Helios checkpoint manifest approved by two operators.
- [ ] Blob DA account funded on Sepolia with a limited budget.
- [ ] Backup, restore, disk guard, log rotation, and alert paths exercised.
- [ ] Firewall scan from outside and inside the VPN matches the port policy.

## What to provide

When the server is ready, provide only:

- private/VPN IP or hostname;
- an individual SSH username and public-key access with sudo;
- disk/device layout and available capacity;
- selected private VPN CIDRs;
- proposed staging chain ID;
- Storage Box destination when available.

Do not send a password or private key. Deployment, genesis generation, contract
deployment, and service activation remain a separate reviewed change window.
