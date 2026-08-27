# Private Testnet-2 Host Automation

These scripts implement the host-preparation portion of
`docs/staging/PRIVATE_TESTNET2_SERVER_PREPARATION.md`. They do not deploy L1
contracts, generate or sign a final checkpoint, start the staging chain, or
permit block `1`.

## Safety boundary

`install-from-hetzner-rescue.sh` is destructive and runs only from the official
Hetzner Rescue System. It requires an exact wipe confirmation, verifies the two
reviewed NVMe serial numbers, installs Ubuntu 24.04 LTS, creates RAID1 plus LVM,
and leaves at least 250 GiB unallocated in the volume group.

`finalize-rescue-install.sh` is the non-destructive pre-reboot gate. It
revalidates the installed image and layout, verifies the preserved staging key,
and disables SSH password authentication before the first normal boot.

The reviewed layout is:

| Mount | Size | Purpose |
| --- | ---: | --- |
| `/` | 80 GiB | Operating system only |
| `/var/lib/docker` | 120 GiB | Images and bounded container logs |
| `/srv/teqoin/l2-geth` | 700 GiB | Staging L2 chaindata |
| `/srv/teqoin/postgres` | 350 GiB | Staging databases and local backups |
| `/srv/teqoin/artifacts` | 100 GiB | Immutable releases, checkpoints, manifests |
| `/var/log` | 40 GiB | Bounded host and audit logs |
| swap | 32 GiB | Emergency-only swap |
| unallocated VG reserve | at least 250 GiB | Incident expansion reserve |

Sepolia execution and Beacon data are intentionally not stored on this host.
They are supplied over a separately authenticated private transport from the
existing testnet infrastructure.

## Orchestration

Run every action from the build host through:

```bash
ops/staging/phase4-host-orchestrator.sh inventory
ops/staging/phase4-host-orchestrator.sh install-rescue
ops/staging/phase4-host-orchestrator.sh provision
ops/staging/phase4-host-orchestrator.sh verify
ops/staging/phase4-host-orchestrator.sh deploy-key
```

The install action is valid only after the server has been placed in Hetzner
Rescue with the dedicated staging SSH public key. The provision action aborts
unless the reviewed storage marker and independent filesystems exist.

The generated GitHub key is repository-scoped and read-only. Application and
client binaries are built on the build host, checksummed, and installed as
immutable release artifacts; staging is not a compiler or development host.

## Component revisions

`components.lock.json` is the source-of-truth lock for independently versioned
components used by this staging release. The Geth and settlement-contract
working trees are intentionally not embedded in the integration repository.
Automation must verify each checkout against the locked revision before it
builds or packages a release.

## Genesis candidate

`build-genesis-candidate.sh` is the only supported path for producing the
private testnet-2 block-zero candidate. It validates clean pinned Geth and
settlement-contract revisions, deploys the four L2 system contracts on a
loopback-only zero-account Anvil process, exports the complete allocation,
initializes two clean Geth datadirs, and compares every block-zero account
proof. It does not deploy L1 contracts, start the staging chain, or produce
block `1`.
