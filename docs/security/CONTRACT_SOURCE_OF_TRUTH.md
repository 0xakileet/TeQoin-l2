# TeQoin Contract Source of Truth

Last verified: 2026-07-11

This document defines which Solidity files are authoritative. A filename containing `V2` or `V3` does not, by itself, make that file active or deployable.

## Status vocabulary

| Status | Meaning |
|---|---|
| `DEPLOYED_ACTIVE` | Its selectors are currently routed by the live L1 diamond, or its address is configured as the active L2 contract. |
| `CANONICAL_CANDIDATE` | Latest maintained source intended for a future deployment, but not necessarily live. |
| `FOUNDATION_ONLY` | Useful prototype or security foundation; not production-enforceable. |
| `LEGACY` | Retained for migration, historical compatibility, or incident reconstruction. |
| `REFERENCE_SNAPSHOT` | A copy for review only. Never edit or deploy from it. |

## Authoritative source tree

All contract development must start in:

`/data/TeQoin/sequencer/src/contracts`

Supporting contract material is colocated without becoming compilable source:

- `sequencer/src/contracts/abi` — generated consumer interfaces.
- `sequencer/src/contracts/verification` — standard JSON verification inputs.
- `sequencer/src/contracts/deployments` — network manifests and deployment records.
- `sequencer/src/contracts/specifications` — protocol and security specifications.

The former root-level duplicate trees were archived under
`/data/TeQoin/backups/contract-layout-cleanup-*` and removed. They are historical
evidence only.

## L1 diamond contracts

Diamond proxy: `0x2BD57c3Ca216F0D38B18BCFD14595F12DfB13C35` on Sepolia.

| Component | Authoritative source | Status | Live implementation |
|---|---|---|---|
| Diamond | `sequencer/src/contracts/diamond/Diamond.sol` | `DEPLOYED_ACTIVE` | proxy address above |
| BridgeFacet | `sequencer/src/contracts/diamond/facets/BridgeFacet.sol` | `UPGRADE_CANDIDATE_UNDEPLOYED` | live implementation remains `0xeAb929AbcCEF3183eE70f2D829eDCbc515282ef1` |
| SequencerFacet | `sequencer/src/contracts/diamond/facets/SequencerFacet.sol` | `UPGRADE_CANDIDATE_UNDEPLOYED` | live implementation remains `0xeC45f2020dC20E545015E915b88f5266e61d99a9` |
| DiamondCutFacet | `sequencer/src/contracts/diamond/facets/DiamondCutFacet.sol` | `DEPLOYED_ACTIVE` | `0xFCC2A963972AE464CDcEaee864293Fbdc817b137` |
| DiamondLoupeFacet | `sequencer/src/contracts/diamond/facets/DiamondLoupeFacet.sol` | `DEPLOYED_ACTIVE` | `0x919aa27d5278BC98bf40BA5A79be468B91f061dA` |
| OwnershipFacet | `sequencer/src/contracts/diamond/facets/OwnershipFacet.sol` | `DEPLOYED_ACTIVE` | `0xCab9AFC42DeC5abbFe60dfB45f669a9B855cd0B8` |
| Shared app storage | `sequencer/src/contracts/diamond/libraries/LibAppStorage.sol` | `DEPLOYED_ACTIVE_LAYOUT` | linked through diamond storage |
| Diamond library | `sequencer/src/contracts/diamond/libraries/LibDiamond.sol` | `DEPLOYED_ACTIVE` | compiled into facets/core |

The live BridgeFacet and SequencerFacet selector sets were read from the diamond loupe on 2026-07-11 and matched the local source before the lifecycle-hardening work began. The local files now contain an undeployed upgrade candidate. A checksummed copy of the former 2026-07-09 reference snapshot is retained in `/data/TeQoin/backups/contract-layout-cleanup-*`.

## Fraud-proof contracts

| Component | Authoritative development source | Status |
|---|---|---|
| BondManager | `sequencer/src/contracts/fraudproof/BondManager.sol` | `FOUNDATION_ONLY` |
| ChallengePeriod | `sequencer/src/contracts/fraudproof/ChallengePeriod.sol` | `FOUNDATION_ONLY` |
| DisputeGame | `sequencer/src/contracts/fraudproof/DisputeGame.sol` | `UNSAFE_PROTOTYPE` |
| FaultProofVM | `sequencer/src/contracts/fraudproof/FaultProofVM.sol` | `UNSAFE_PROTOTYPE` |
| SequencerFacetV3 | `sequencer/src/contracts/fraudproof/SequencerFacetV3.sol` | `LEGACY_PROTOTYPE` |

`sequencer/src/contracts/fraudproof/SequencerFacetV3.sol` is not the latest active sequencer facet. Its active replacement is `sequencer/src/contracts/diamond/facets/SequencerFacet.sol`, which includes DA policy, EIP-4844 `blobhash(i)` binding, state commitments, and migration controls.

The fraud-proof contracts must not be described as a complete EVM fault-proof system. `DisputeGame` still has an incomplete bisection state model and `FaultProofVM` does not verify canonical Ethereum state roots or arbitrary EVM execution.

## L2 contracts

| Component | Authoritative source | Status | Active address / note |
|---|---|---|---|
| L2BridgeV3 | `sequencer/src/contracts/l2/L2BridgeV3.sol` | `CANONICAL_CANDIDATE` | not proven to match live bytecode |
| L2BridgeV2 | `sequencer/src/contracts/l2/L2BridgeV2.sol` | `LEGACY_COMPATIBLE` | live API resembles V2 |
| Active L2 bridge | deployment bytecode only | `DEPLOYED_ACTIVE` | `0xBC6ad4965241EA4260eb571C936576a4F537D67B` |
| L1 gas/blob fee oracle | `sequencer/src/contracts/l2/L1GasPriceOracle.sol` | `DEPLOYED_ACTIVE` | `0x5047C8FAb5dd75303EA467B96B6ca74bED9EE969` on L2 |
| Faucet | `sequencer/src/contracts/l2/TeqoinFaucet.sol` | `DEPLOYED_ACTIVE_AUXILIARY` | `0xC19813C768eF259C3d2B0180062813EAd54c9AC2` |
| ETH staking | `sequencer/src/contracts/l2/ETHStaking.sol` | `DEPLOYED_ACTIVE` | deployment records required before upgrade |
| `l2bridge.sol` | `sequencer/src/contracts/l2/l2bridge.sol` | `LEGACY` | do not use for new deployment |
| `l2token.sol` | `sequencer/src/contracts/l2/l2token.sol` | `LEGACY` | retained for historical token behavior |

The active L2 bridge does not expose the complete `L2BridgeV3` rate-limit getter API. Never claim that `L2BridgeV3.sol` exactly represents the live contract until runtime bytecode or verified deployment metadata proves it.

## Change workflow

1. Start from a ticket naming the target contract and its current status.
2. Modify only the authoritative source under `sequencer/src/contracts`.
3. Add or update Foundry tests under `sequencer/test`.
4. Run `forge fmt --check`, `forge build`, and `forge test -vv`.
5. Generate a storage-layout diff for every diamond storage change.
6. Generate selectors and compare them against every existing diamond facet before a cut.
7. Produce ABI and verification artifacts from the exact commit being deployed.
8. Create a deployment manifest containing commit, chain ID, proxy/facet address, constructor args, bytecode hash, selectors, tx hash, and verification status.
9. Deploy through a reviewed runbook and verify on-chain selectors/state.
10. Update this file only after on-chain verification succeeds.

## Non-negotiable rules

- Never deploy from ABI, verification, deployment-record, specification, or backup directories.
- Never infer deployment status from a version suffix.
- Never reorder existing `LibAppStorage.AppStorage` fields.
- Never replace a mapped struct layout without proving append-only compatibility.
- Never activate a fraud-proof or DA enforcement mode solely because unit tests pass.
- If a contract is absent from this document, treat it as inactive until classified.
