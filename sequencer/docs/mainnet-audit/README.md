# TeQoin Mainnet Contract Audit Workspace

The mainnet contract candidate and its audit workspace now live entirely in
`sequencer/mainnet-contracts/` (its own git repository; origin
`TeQoin-Blockchain/teqoin-mainnet-contracts-Tranche-A`). This directory
existed as a separate, earlier snapshot of that review and has been retired
in favor of a single authoritative doc, to stop the two copies drifting apart.

Authoritative doc: [`sequencer/mainnet-contracts/docs/mainnet-audit/COINSULT_REMEDIATION_LEDGER.md`](../mainnet-contracts/docs/mainnet-audit/COINSULT_REMEDIATION_LEDGER.md) —
scope boundary, candidate contract inventory, the Coinsult external audit's
findings and dispositions (Diamond, Escrow, Facets, Fees, Governance, L2,
Libraries, TokenPairRegistry), residual risks, test coverage, isolated
testnet rehearsal evidence, and the current verification snapshot.

## Scope boundary (unchanged)

`mainnet-contracts/` is an isolated candidate protocol tree. It is not the
live TeQoin testnet and must not be deployed or copied over the active
testnet contracts under `src/contracts/`. A future mainnet implementation
uses its own source tree, deployment manifest, chain configuration, storage
namespace, and migration plan.

## Historical detail

The original archive intake evidence (`/data/Contracts-to-check.zip` review,
internal `MN-*` findings, tool baselines, architecture reconstruction) that
used to be split across a dozen files in this directory is retired; it is
summarized in the "Origin" section of the authoritative doc above and
preserved in full in this repository's git history if ever needed.
