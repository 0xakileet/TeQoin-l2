# Deployed Contract Map

Generated: `2026-07-09T19:08:24+02:00`

## L1 / Sepolia

| Component | Address | Status | Notes |
|---|---:|---|---|
| Diamond proxy | `0x2BD57c3Ca216F0D38B18BCFD14595F12DfB13C35` | deployed | code bytes: `250` |
| Diamond facets from loupe | see below | deployed | active facet addresses returned by `facetAddresses()` |
| Bridge facet implementation | `0xeAb929AbcCEF3183eE70f2D829eDCbc515282ef1` | deployed | from fraudproof deployment record and current loupe list |
| Sequencer facet implementation | `0xeC45f2020dC20E545015E915b88f5266e61d99a9` | deployed/active | current 25-selector facet from diamond loupe, re-verified 2026-07-11 |
| Older fraud-proof sequencer facet | `0x188EaCb0356d0e07Ff731E48CfB97Ab4009260bB` | historical/foundation record | not the currently routed active SequencerFacet |
| BondManager | `0x84dEA33A5203b2d24EfC5d1E7d8571B75B59A8A5` | deployed/foundation | fraud-proof foundation, not production fault proof yet |
| FaultProofVM | `0xBeE05D45E61B8388EeA7E5000B344Ca39908E95F` | deployed/foundation | simplified VM; audit blockers remain |
| ChallengePeriod | `0x75aBf3f0167040e569B220fc577c7A25CE4E9671` | deployed/foundation | challenge-period helper |
| DisputeGame | `0xd33004dfD752DE922C7FA1c6500F2E936589aD1E` | deployed/foundation | bisection/dispute prototype; audit blockers remain |
| L1 gas price oracle env address | `0x5047C8FAb5dd75303EA467B96B6ca74bED9EE969` | not L1 bytecode | Sepolia code bytes: `0`; L2 code bytes: `3965` |

### Current Diamond Facets From Loupe

```text
[0xFCC2A963972AE464CDcEaee864293Fbdc817b137, 0xeAb929AbcCEF3183eE70f2D829eDCbc515282ef1, 0x5E3A9432a2D6eb0c5D362A0A2F58Bc02Db45850D, 0x919aa27d5278BC98bf40BA5A79be468B91f061dA, 0xCab9AFC42DeC5abbFe60dfB45f669a9B855cd0B8, 0xeC45f2020dC20E545015E915b88f5266e61d99a9]
```

## L2 / TeQoin L2

| Component | Address | Status | Notes |
|---|---:|---|---|
| Active L2 bridge | `0xBC6ad4965241EA4260eb571C936576a4F537D67B` | deployed | code bytes: `5310`; V2-style live API, not full V3 getter API |
| Active faucet | `0xC19813C768eF259C3d2B0180062813EAd54c9AC2` | deployed | code bytes: `5279`; see `deployment-records/TEQOIN_FAUCET_DEPLOYMENT.md` |
| L2 staking | `0xCab9AFC42DeC5abbFe60dfB45f669a9B855cd0B8` | deployed | code bytes: `3991` |
| L1 gas/blob fee oracle | `0x5047C8FAb5dd75303EA467B96B6ca74bED9EE969` | deployed on L2 | despite env name, code exists on L2 |
| tqDAI | `0xB96A869c74Be2eD561D95a77408505371F287d16` | deployed | wrapped DAI token; bridge pointer updated to active L2 bridge |
| tqUSDC | `0xe819EB5be34B20f1FEC012c0DAf960397A0Fb386` | deployed | wrapped USDC token; bridge pointer updated to active L2 bridge |
| tqUSDT | `0xfcc025A3E170DF62de0e25AF7CeAf1C89aBfe6E9` | deployed | wrapped USDT token; bridge pointer updated to active L2 bridge |

## L1 Token Pair Inputs

| L1 Token | L2 Wrapped Token |
|---:|---:|
| `0x3c4754c69ec92F6C2dA994F5b0DBd5c5Bbaea33E` | `0xB96A869c74Be2eD561D95a77408505371F287d16` |
| `0xfBB4e79F1180E2BE5Ddc3A336d167610327AE455` | `0xe819EB5be34B20f1FEC012c0DAf960397A0Fb386` |
| `0x8642de21C9c0e582a72C372399d9d889be29eae9` | `0xfcc025A3E170DF62de0e25AF7CeAf1C89aBfe6E9` |
