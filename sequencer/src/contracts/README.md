# TeQoin Solidity Contracts

This is the only authoritative Solidity development tree.

Machine-readable status is in `contract-status.json`.

## Directory layout

- `diamond/` - active L1 diamond source and upgrade initializer.
- `fraudproof/` - integrated fraud-proof foundation and specifications.
- `l2/` - L2 bridge, fee oracle, faucet, staking, and legacy compatibility source.
- `mocks/` - Foundry test contracts.
- `abi/` - exported consumer ABIs. These are not Solidity source.
- `verification/` - standard JSON verification inputs.
- `deployments/` - network deployment manifests and operational records.
- `specifications/` - protocol and audit specifications retained beside the contracts they describe.

There are no second editable contract trees at the repository root. Historical
copies are archived under `/data/TeQoin/backups` and must never be deployed.

## Active L1 diamond path

- `diamond/Diamond.sol`
- `diamond/facets/BridgeFacet.sol`
- `diamond/facets/SequencerFacet.sol`
- `diamond/facets/DiamondCutFacet.sol`
- `diamond/facets/DiamondLoupeFacet.sol`
- `diamond/facets/OwnershipFacet.sol`
- `diamond/libraries/LibAppStorage.sol`
- `diamond/libraries/LibDiamond.sol`

`diamond/facets/SequencerFacet.sol` is the active batch, state-commitment, and DA facet. Do not replace it with `fraudproof/SequencerFacetV3.sol`.

## Fraud-proof status

The `fraudproof` directory is a foundation/prototype area. It is useful for bond, challenge-window, invalidation, and dispute integration development, but it is not a complete production EVM fault-proof implementation.

See `/data/TeQoin/docs/security/CONTRACT_SOURCE_OF_TRUTH.md` and `/data/TeQoin/docs/security/CONTRACT_PRODUCTION_READINESS_REVIEW_20260711.md` before changing or deploying these contracts.

## L2 status

`l2/L2BridgeV3.sol` is the latest development candidate, but it is not currently proven to match the active L2 bridge bytecode. `l2/L2BridgeV2.sol`, `l2/l2bridge.sol`, and `l2/l2token.sol` are compatibility or legacy sources.

## Required checks

```bash
cd /data/TeQoin/sequencer
forge fmt --check
forge build
forge test -vv
forge inspect src/contracts/diamond/facets/BridgeFacet.sol:BridgeFacet methodIdentifiers
forge inspect src/contracts/diamond/facets/SequencerFacet.sol:SequencerFacet methodIdentifiers
```
