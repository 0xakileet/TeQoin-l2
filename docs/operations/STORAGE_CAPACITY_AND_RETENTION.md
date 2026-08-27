# Storage Capacity And Retention

## Storage layout

- `/var/lib/docker/volumes/docker_postgres-data`: PostgreSQL data for the sequencer and indexers. This remains on the RAID root filesystem.
- `/data/ethereum/sepolia-new/geth`: Sepolia execution-node data on the dedicated chain-data disk.
- `/data/ethereum/sepolia-new/lighthouse`: Sepolia consensus-node data on the dedicated chain-data disk.
- `/data/teqoin-regen-data`: TeQoin L2 execution-node data on the RAID root filesystem.

Do not place consensus-client or execution-client databases under `/var/log` or inside container writable layers.

## Retention controls

- Docker uses `json-file` logging with `max-size=100m`, `max-file=5`, and compression.
- Journald is limited to 1 GiB and 14 days.
- High-volume `npm` and Docker service output is retained by journald/Docker and is not duplicated into syslog.
- Rsyslog files rotate daily or at 250 MiB and retain seven compressed rotations.
- Lighthouse uses protocol-bounded blob pruning. Indefinite `--supernode` blob retention is disabled.
- PostgreSQL limits temporary files to 1 GiB per backend so an analytical API query cannot exhaust the host filesystem.

## Monitoring

`teqoin-storage-monitor.timer` runs every five minutes. Its machine-readable status is:

```text
/var/lib/teqoin-monitor/storage-status.env
```

Thresholds:

- Below 85%: `ok`
- 85% to 91%: `warning`
- 92% and above: `critical`

The monitor checks both `/` and `/data/ethereum/sepolia-new` and records PostgreSQL volume size. Messages are emitted under the `teqoin-storage-monitor` syslog identifier.

## Capacity policy

- Start capacity expansion at 80% utilization.
- Complete expansion before 85% utilization.
- Treat 92% as an incident; do not wait for 100%.
- Keep at least 20% free space on database volumes for PostgreSQL temporary files, index maintenance, and recovery.
- Keep PostgreSQL on a dedicated production volume before mainnet. Testnet currently shares the RAID root filesystem.
- Do not delete PostgreSQL, Geth, Lighthouse, batch-artifact, or recovery data as an emergency cleanup action without a reviewed retention or restore plan.

## Verification commands

```bash
df -h / /data/ethereum/sepolia-new
cat /var/lib/teqoin-monitor/storage-status.env
systemctl status teqoin-storage-monitor.timer
systemctl status teqoin-logrotate-hourly.timer
docker system df -v
journalctl --disk-usage
```
