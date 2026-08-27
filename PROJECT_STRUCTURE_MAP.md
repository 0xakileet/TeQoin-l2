# TeQoin Project Structure Map

This file maps the consolidated `/data/TeQoin` layout. Contract source and its supporting exports now have one home under `sequencer/src/contracts`; mutable runtime data remains outside the source tree.

## High-Level Source Of Truth

| Area | Source-of-truth path | Notes |
| --- | --- | --- |
| Sequencer services | `/data/TeQoin/sequencer/src/services` | Main TypeScript runtime services. |
| Sequencer scripts | `/data/TeQoin/sequencer/src/scripts` | Verification, monitoring, DA, fraud-proof helper scripts. |
| L1 diamond contracts | `/data/TeQoin/sequencer/src/contracts/diamond` | Active diamond/facet contract source path. |
| Fraud-proof contracts integrated with sequencer | `/data/TeQoin/sequencer/src/contracts/fraudproof` | Active integrated fraud-proof contract path. |
| L2 contracts | `/data/TeQoin/sequencer/src/contracts/l2` | L2 bridge, faucet, oracle, staking/token contracts. |
| Rust native core | `/data/TeQoin/teqoin-core` | Merkle, compression, batch codec, crypto, FFI, L1 tx manager crates. |
| L2 indexer | `/data/TeQoin/l2-indexer` | Public TeQoin block explorer/indexer API. |
| Sepolia indexer | `/data/TeQoin/sepolia-indexer` | L1/Sepolia-side indexer API. |
| Custom L2 geth | `/data/TeQoin/teqoin-geth` | Modified geth source/build tree. |
| Contract ABIs | `/data/TeQoin/sequencer/src/contracts/abi` | ABI exports used by frontend/backend/security review. |
| Contract verification inputs | `/data/TeQoin/sequencer/src/contracts/verification` | Etherscan/source verification standard-json artifacts. |
| Deployment records | `/data/TeQoin/sequencer/src/contracts/deployments` | Network addresses and deployment manifests. |
| Contract specifications | `/data/TeQoin/sequencer/src/contracts/specifications` | Cannon, fraud-proof, and audit specifications. |
| Batch artifact store | `/data/TeQoin/batch-artifact-store` | Local DA/batch artifacts used by verifier and controlled tests. |

## Smart Contracts

### Active L1 Diamond Contracts

| Contract | Path | Role |
| --- | --- | --- |
| `Diamond.sol` | `/data/TeQoin/sequencer/src/contracts/diamond/Diamond.sol` | Diamond proxy root. |
| `BridgeFacet.sol` | `/data/TeQoin/sequencer/src/contracts/diamond/facets/BridgeFacet.sol` | L1 bridge/deposit/withdrawal facet. |
| `SequencerFacet.sol` | `/data/TeQoin/sequencer/src/contracts/diamond/facets/SequencerFacet.sol` | Batch submission, state commitment, DA/fraud-proof hooks. |
| `DiamondCutFacet.sol` | `/data/TeQoin/sequencer/src/contracts/diamond/facets/DiamondCutFacet.sol` | Diamond upgrade selector management. |
| `DiamondLoupeFacet.sol` | `/data/TeQoin/sequencer/src/contracts/diamond/facets/DiamondLoupeFacet.sol` | Diamond introspection. |
| `OwnershipFacet.sol` | `/data/TeQoin/sequencer/src/contracts/diamond/facets/OwnershipFacet.sol` | Diamond ownership. |
| `LibAppStorage.sol` | `/data/TeQoin/sequencer/src/contracts/diamond/libraries/LibAppStorage.sol` | Shared diamond storage layout. Must be reviewed before every cut. |
| `LibDiamond.sol` | `/data/TeQoin/sequencer/src/contracts/diamond/libraries/LibDiamond.sol` | Diamond storage/selector library. |
| `DiamondInit.sol` | `/data/TeQoin/sequencer/src/contracts/diamond/upgradeInitializers/DiamondInit.sol` | Initializer logic. |

### Active Fraud-Proof Foundation Contracts

| Contract | Path | Role |
| --- | --- | --- |
| `BondManager.sol` | `/data/TeQoin/sequencer/src/contracts/fraudproof/BondManager.sol` | Bond accounting foundation. |
| `ChallengePeriod.sol` | `/data/TeQoin/sequencer/src/contracts/fraudproof/ChallengePeriod.sol` | Challenge/finality period handling. |
| `DisputeGame.sol` | `/data/TeQoin/sequencer/src/contracts/fraudproof/DisputeGame.sol` | Dispute skeleton. |
| `FaultProofVM.sol` | `/data/TeQoin/sequencer/src/contracts/fraudproof/FaultProofVM.sol` | Simplified fault-proof VM skeleton, not full Cannon-style EVM FPVM. |
| `SequencerFacetV3.sol` | `/data/TeQoin/sequencer/src/contracts/fraudproof/SequencerFacetV3.sol` | Fraud-proof/state-commitment sequencer facet variant. |

### Active L2 / Utility Contracts

| Contract | Path | Role |
| --- | --- | --- |
| `L1GasPriceOracle.sol` | `/data/TeQoin/sequencer/src/contracts/l2/L1GasPriceOracle.sol` | L1 gas/blob fee oracle. |
| `L2BridgeV3.sol` | `/data/TeQoin/sequencer/src/contracts/l2/L2BridgeV3.sol` | Current L2 bridge generation with withdrawal limits. |
| `L2BridgeV2.sol` | `/data/TeQoin/sequencer/src/contracts/l2/L2BridgeV2.sol` | Older L2 bridge version retained for reference. |
| `TeqoinFaucet.sol` | `/data/TeQoin/sequencer/src/contracts/l2/TeqoinFaucet.sol` | L2 faucet contract. |
| `ETHStaking.sol` | `/data/TeQoin/sequencer/src/contracts/l2/ETHStaking.sol` | L2 staking contract. |
| `l2bridge.sol` | `/data/TeQoin/sequencer/src/contracts/l2/l2bridge.sol` | Legacy/original L2 bridge contract source. |
| `l2token.sol` | `/data/TeQoin/sequencer/src/contracts/l2/l2token.sol` | Legacy/original L2 token contract source. |
| `MockStablecoin.sol` | `/data/TeQoin/sequencer/src/contracts/mocks/MockStablecoin.sol` | Testnet mock ERC20. |

### Backup / Historical Contract Copies

| Path | Notes |
| --- | --- |
| `/data/TeQoin/backups/cleanup_unused_20260625_110802` | Historical cleanup backup containing older copied `.sol` files. Not active runtime source. |
| `/data/TeQoin/backups/contract-layout-cleanup-*` | Checksummed archive of removed root-level contract snapshots. Never deploy from it. |

## ABIs And Verification Artifacts

| Path | Purpose |
| --- | --- |
| `/data/TeQoin/sequencer/src/contracts/abi/BridgeFacetV3.abi.json` | Bridge facet ABI export. |
| `/data/TeQoin/sequencer/src/contracts/abi/SequencerFacetV3.abi.json` | Sequencer facet ABI export. |
| `/data/TeQoin/sequencer/src/contracts/abi/SequencerFacetStateCommitment.abi.json` | State commitment ABI export. |
| `/data/TeQoin/sequencer/src/contracts/abi/TeqoinFaucet.abi.json` | Faucet ABI export. |
| `/data/TeQoin/sequencer/src/contracts/verification/BridgeFacetV3_standard_json_input.json` | Etherscan-style verification input. |
| `/data/TeQoin/sequencer/src/contracts/verification/SequencerFacetV3_standard_json_input.json` | Etherscan-style verification input. |
| `/data/TeQoin/sequencer/src/contracts/deployments/sepolia/fraudproof-foundation-2026-06-22.json` | Fraud-proof deployment record. |

## Runtime Services

| Systemd service | Working directory / purpose |
| --- | --- |
| `teqoin-sequencer.service` | `/data/TeQoin/sequencer`, main sequencer. |
| `teqoin-l2-indexer.service` | `/data/TeQoin/l2-indexer`, L2 API/indexer. |
| `teqoin-sepolia-indexer.service` | `/data/TeQoin/sepolia-indexer`, Sepolia API/indexer. |
| `teqoin-event-gateway.service` | `/data/TeQoin/sequencer`, websocket/event gateway. |
| `teqoin-rpc-filter.service` | RPC filter proxy from `/root/optimistic-rollup/infrastructure`. |
| `teqoin-fraudproof-overwatch.service` | Fraud-proof monitoring script. |
| `teqoin-fraudproof-shadow-verifier.service` | Shadow verifier loop. |
| `sepolia-geth.service` | Dockerized Sepolia execution node. |
| `sepolia-lighthouse.service` | Dockerized Sepolia beacon node. |
| `teqoin-disk-guard.timer` | Disk/log monitor. |

## Key Sequencer Runtime Files

| Path | Purpose |
| --- | --- |
| `/data/TeQoin/sequencer/src/services/batch-submitter.service.ts` | Batch planning, Merkle, DA, L1 submission, withdrawal queueing. |
| `/data/TeQoin/sequencer/src/services/l1-blob-da.service.ts` | Blob DA tx/artifact lifecycle. |
| `/data/TeQoin/sequencer/src/services/batch-artifact-store.service.ts` | Local batch artifact persistence. |
| `/data/TeQoin/sequencer/src/services/batch-planner.ts` | Smart batch sizing/planning. |
| `/data/TeQoin/sequencer/src/services/l1-gas-price-oracle-updater.service.ts` | L1 gas/blob fee oracle updater. |
| `/data/TeQoin/sequencer/src/services/l1-signer-coordinator.service.ts` | Signer/nonce coordination. |
| `/data/TeQoin/sequencer/src/services/l1-listener.service.ts` | L1 deposit/event listener. |
| `/data/TeQoin/sequencer/src/services/l2-processor.service.ts` | L2 deposit processor. |
| `/data/TeQoin/sequencer/src/services/l2-withdrawal-listener.service.ts` | L2 withdrawal listener. |
| `/data/TeQoin/sequencer/src/services/withdrawal-finalizer.service.ts` | L1 withdrawal finalizer. |
| `/data/TeQoin/sequencer/src/event-gateway.ts` | Backend websocket/event feed. |

## Rust Native Core

| Crate | Path | Role |
| --- | --- | --- |
| `merkle` | `/data/TeQoin/teqoin-core/crates/merkle` | Merkle roots/proofs. |
| `batch-codec` | `/data/TeQoin/teqoin-core/crates/batch-codec` | Batch wire codec validation/encoding. |
| `compression` | `/data/TeQoin/teqoin-core/crates/compression` | zstd/brotli compression helpers. |
| `crypto` | `/data/TeQoin/teqoin-core/crates/crypto` | Crypto/signature helpers. |
| `types` | `/data/TeQoin/teqoin-core/crates/types` | Shared native types. |
| `ffi` | `/data/TeQoin/teqoin-core/crates/ffi` | NAPI/Node bridge. |
| `l1-tx-manager` | `/data/TeQoin/teqoin-core/crates/l1-tx-manager` | Rust L1 tx manager foundations. |

## Data / Artifacts

| Path | Keep? | Reason |
| --- | --- | --- |
| `/data/TeQoin/batch-artifact-store` | Yes | Local DA and batch artifacts used by verifier/testing. |
| `/data/TeQoin/fraudproof-evidence` | Yes | Fraud-proof evidence examples. |
| `/data/TeQoin/backups` | Yes | Small deployment/config backup artifacts. |
| `/data/TeQoin-private/secure-env-backups` | Yes, root-only | Sensitive backups and wallet notes kept outside the Git repository. |
| `/data/TeQoin/sequencer/src/database/migrations/legacy` | Archived source | Legacy sequencer SQL retained for migration history; not applied automatically. |

## Sensitive Files

Real runtime secrets are root-only and should not be copied into reports:

| Path | Notes |
| --- | --- |
| `/data/TeQoin/sequencer/.env` | Runtime sequencer env and keys. |
| `/data/TeQoin/l2-indexer/.env` | Runtime L2 indexer env. |
| `/data/TeQoin/sepolia-indexer/.env` | Runtime Sepolia indexer env. |
| `/data/TeQoin-private/secure-env-backups` | Historical env backups and wallet notes, outside the repository. |

Safe redacted references:

| Path |
| --- |
| `/data/TeQoin/sequencer/.env.example.redacted` |
| `/data/TeQoin/l2-indexer/.env.example.redacted` |
| `/data/TeQoin/sepolia-indexer/.env.example.redacted` |

## Current Cleanup Policy

- All editable Solidity lives under `/data/TeQoin/sequencer/src/contracts`.
- ABI, verification, deployment, and specification files are colocated there but are not Solidity deployment source.
- Mutable batch artifacts and evidence stay outside `src` because live services write them.
- Historical source copies belong only in checksummed archives under `/data/TeQoin/backups`.
- Secrets remain root-only and outside version control.
