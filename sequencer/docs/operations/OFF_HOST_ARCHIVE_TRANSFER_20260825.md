# Off-Host Archive Transfer - 2026-08-25

## Current inventory

| Archive | Logical size | SHA-256 |
| --- | ---: | --- |
| `ops/cold-archives/sepolia-logs-20260824T185058Z/logs.csv.zst` | 15.1 GB | `3f4d6e82c3435b031959aca32a97c6a831cc7d1cb017e7028193c36add90b726` |
| `ops/cold-archives/l2-recovery-20260610/teqoin-archive.tar.zst` | 40.0 GB | `be3871833674f1cb69e81412f0687fb15d0413af974a669a1990b9e02749bbad` |

The Sepolia directory also contains `logs.row-count`, `manifest.txt`, and a
`SHA256SUMS` manifest. The L2 recovery directory contains its own
`SHA256SUMS` manifest.

Both source manifests were revalidated locally on 2026-08-25 before transfer
preparation. The archives remain on the local node until an off-host
destination is supplied and independently verified.

## Required transfer order

1. Create a dedicated immutable/versioned directory on the Storage Box.
2. Transfer each complete archive directory, including `SHA256SUMS`, manifests,
   and row-count evidence.
3. Run `sha256sum -c SHA256SUMS.portable` on the remote host, not against a
   mounted local cache.
4. Record destination, transfer timestamp, remote filesystem/object version,
   and checksum output in this document or an incident ticket.
5. Test-read the zstd frame and list the tar archive without extracting it.
6. Confirm that at least one authorized operator other than the source host can
   retrieve the archive.
7. Delete the local 53 GiB source only after steps 3-6 pass.
8. Recheck disk usage and retain the small checksum/transfer receipt locally.

## Current blocker

The Storage Box host/path and credentials have not been supplied. No transfer
or deletion has been attempted.

The fail-closed transfer command is prepared at
`scripts/operations/transfer-cold-archives-to-storage-box.sh`. It requires
strict known-host verification and non-interactive SSH authentication, resumes
partial transfers, regenerates portable checksums, validates both zstd streams,
lists the recovery tar remotely, and writes a local receipt. It deliberately
contains no local-delete operation.

Dry-run validation completed successfully with a syntactically valid placeholder
destination. Once the real destination is supplied, the operator runs:

```bash
STORAGE_BOX_SSH_KEY=/absolute/path/to/key \
  scripts/operations/transfer-cold-archives-to-storage-box.sh \
  USER@HOST:/absolute/versioned/archive/path
```
