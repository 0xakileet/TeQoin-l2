# Repository Layout Cleanup

Date: 2026-07-16

## Result

TeQoin now has one editable Solidity source tree:

`/data/TeQoin/sequencer/src/contracts`

Contract-facing support files are colocated beneath that tree:

- `abi/` - exported consumer ABIs
- `verification/` - standard JSON verification inputs
- `deployments/` - deployment manifests and address records
- `specifications/` - protocol and audit specifications

Mutable runtime data remains outside `src`:

- `/data/TeQoin/batch-artifact-store`
- `/data/TeQoin/fraudproof-evidence`

These paths were not moved because active DA and fraud-proof verifier tooling uses
them. Runtime output must not be mixed into the source tree.

## Removed Duplicate Trees

The former root-level `abi`, `contract-registry`, `faucet`, `fraudproof`,
`faultproof-cannon`, and `verification` directories were consolidated. Duplicate
Solidity snapshots were not copied into the canonical tree because several were
older than the maintained contracts and would create ambiguous or conflicting
build inputs.

Before removal, the complete old layout was archived with a SHA-256 manifest at:

`/data/TeQoin/backups/contract-layout-cleanup-20260716T200628+0200`

The archive is historical evidence only and must never be used as a deployment
source.

## Other Cleanup

- Legacy top-level SQL moved to `sequencer/src/database/migrations/legacy`.
- Security and contract review documents moved to `docs/security`.
- Audit tarballs moved to ignored `backups/audit-packages`.
- Sensitive environment backups moved outside Git to
  `/data/TeQoin-private/secure-env-backups` with root-only permissions.
- Extracted copies of already checksummed audit archives were removed.

No live service path, database, chain state, batch artifact, or evidence file was
changed by this cleanup.
