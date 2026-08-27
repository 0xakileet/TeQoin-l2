# Testnet-1 Administrator Role Rotation

Date: 2026-08-25

## Decision

The EIP-7702 delegation on
`0x905179aA177fD8727ce67479Fb562f2472704b31` is intentional. The address is
being retired from protocol administration because its receive path forwards
incoming value, making routine gas funding unreliable. This is an operational
rotation, not incident containment.

The fresh replacement testnet-1 administrator is:

`0xb901A7965FbFEa2570a3CA97e2ef7605Eb7475b9`

Its encrypted keystore and independent password are stored outside every Git
repository under `/root/teqoin-secrets/testnet2-20260825/` with root-only
permissions. Private key material is intentionally omitted.

## Inventory method

The inventory combines live getters at Sepolia head `11566133` and TeQoin L2
head `3326787`, deployment records, all indexed contract-creation transactions
from the old administrator, dynamic role checks, and candidate timelock checks.

The old address is not a registered L1 sequencer, is not a registered
watchtower, and holds no role on the isolated candidate timelock. Candidate L1
governance is already held by its timelock and Safe stand-ins.

## Transferable Sepolia roles

| Contract | Address | Role | Transfer mechanism | Status |
| --- | --- | --- | --- | --- |
| Testnet-1 diamond | `0x2BD57c3Ca216F0D38B18BCFD14595F12DfB13C35` | owner | two-step `transferOwnership` then `acceptOwnership` | pending |
| BondManager prototype | `0x84dEA33A5203b2d24EfC5d1E7d8571B75B59A8A5` | owner | immediate `transferOwnership` | pending |
| BondManager prototype | `0x84dEA33A5203b2d24EfC5d1E7d8571B75B59A8A5` | treasury recipient | `setTreasury` | pending |
| ChallengePeriod prototype | `0x75aBf3f0167040e569B220fc577c7A25CE4E9671` | owner | immediate `transferOwnership` | pending |
| DisputeGame prototype | `0xd33004dfD752DE922C7FA1c6500F2E936589aD1E` | owner | immediate `transferOwnership` | pending |

## Non-transferable legacy authority

`FaultProofVM` prototype
`0xBeE05D45E61B8388EeA7E5000B344Ca39908E95F` stores the old address as owner
but exposes no ownership-transfer function. Its only owner action is
`setDisputeGame(address)`, and the live value is already the expected
`0xd33004dfD752DE922C7FA1c6500F2E936589aD1E`.

This role cannot be moved in place. The contract is a retired simplified
prototype and must not be included in staging or mainnet. Complete removal
requires deploying the replacement fault-proof system and rewiring settlement,
not an ownership transaction.

## Transferable TeQoin L2 roles

Every row below currently resolves `owner()` to the old administrator and uses
immediate OpenZeppelin-style `transferOwnership(address)`.

| Contract | Address | Status |
| --- | --- | --- |
| Legacy TEQ token | `0x15Fb1C8F5849F931C65f1Abf5258e92173EfD786` | pending |
| Legacy L2 bridge | `0x13439C345Fe109770d29429b3BdFE927b18EeF3B` | pending |
| Legacy ETH staking | `0xFCC2A963972AE464CDcEaee864293Fbdc817b137` | pending |
| Current TEQ token | `0x5E3A9432a2D6eb0c5D362A0A2F58Bc02Db45850D` | pending |
| Legacy L2 bridge | `0x919aa27d5278BC98bf40BA5a79be468B91f061dA` | pending |
| Current ETH staking | `0xCab9AFC42DeC5abbFe60dfB45f669a9B855cd0B8` | pending |
| tqUSDT | `0xfcc025A3E170DF62de0e25AF7CeAf1C89aBfe6E9` | pending |
| tqUSDC | `0xe819EB5be34B20f1FEC012c0DAf960397A0Fb386` | pending |
| tqDAI | `0xB96A869c74Be2eD561D95a77408505371F287d16` | pending |
| Active L2 bridge | `0xBC6ad4965241EA4260eb571C936576a4F537D67B` | pending |
| Historical V3 bridge | `0xeAb929AbcCEF3183eE70f2D829eDCbc515282ef1` | pending |
| Retired faucet | `0x49E205D83503b55db214192F2d8a17d46EEFbD59` | pending |
| Active faucet | `0xC19813C768eF259C3d2B0180062813EAd54c9AC2` | pending |

## Isolated candidate note

The isolated candidate L2 bridge
`0x6456996a87f716E29aCB50948B98f5c2860d4dF7` has the old administrator baked
into its immutable `DEPOSIT_PROCESSOR`. It has no owner role and cannot be
rotated. The candidate is not active testnet settlement and must not be reused.
The staging deployment uses the current deterministic system-depositor design
instead.

## Funding and execution state

At inventory time the old administrator held only `21947649400525` wei on
Sepolia, which is insufficient for the complete L1 rotation. It has ample L2
balance. L1 execution therefore requires a reviewed gas-funding path that does
not depend on an ordinary incoming transfer to the delegated account.

No ownership transaction had been sent when this inventory was written.
