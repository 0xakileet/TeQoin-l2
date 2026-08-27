# TeQoin L2 Faucet Deployment

## Active Contract

- Contract: `TeqoinFaucet`
- Active address: `0xC19813C768eF259C3d2B0180062813EAd54c9AC2`
- Network: TeQoin L2 testnet
- RPC: `http://127.0.0.1:8545`
- Deploy tx: `0xae29a7b321562b1ca702222c9fc1014ddc6ad0e982b8e159228b9daf9796b2c4`
- Owner: `0x905179aA177fD8727ce67479Fb562f2472704b31`
- Source: `/data/TeQoin/sequencer/src/contracts/l2/TeqoinFaucet.sol`
- ABI: `/data/TeQoin/sequencer/src/contracts/abi/TeqoinFaucet.abi.json`

Previous contract `0x49E205D83503b55db214192F2d8a17d46EEFbD59` was replaced so the faucet can support both full-package claims and ETH-only claims. Remaining funds were rescued into the active contract.

## Claim Functions

Full package:

- `claim()` - caller claims for self.
- `claimFor(address recipient)` - backend/operator claims for recipient.
- Pays `0.001` L2 ETH plus all enabled ERC20 drips.

ETH-only:

- `claimNative()` - caller claims only L2 ETH for self.
- `claimNativeFor(address recipient)` - backend/operator claims only L2 ETH for recipient.
- Pays only `0.001` L2 ETH.

Both claim modes share the same per-recipient cooldown. A wallet cannot claim full package and ETH-only in the same cooldown window.

## Claim Policy

- Cooldown: `86400` seconds, one claim per recipient per day across both modes.
- Native ETH drip: `0.001` L2 ETH per claim.
- ERC20 drips for full package:
  - tqDAI: `25` per claim, token `0xb96a869c74be2ed561d95a77408505371f287d16`
  - tqUSDC: `25` per claim, token `0xe819eb5be34b20f1fec012c0daf960397a0fb386`
  - tqUSDT: `25` per claim, token `0xfcc025a3e170df62de0e25af7ceaf1c89abfe6e9`

## Current Funding After Verification Claims

- ETH: `9.997` L2 ETH
- tqDAI: `249,950`
- tqUSDC: `249,950`
- tqUSDT: `249,950`

## Verification Transactions

- Native-only claim test: `0x09c4e743be0fc7da1bd3f3adc8758c03772d3858b6587d94fbdf2f1a07c4e27a`
- Full-package claim test: `0xc17f05084b3907c1af1da360b4f13afe3ada36c74084d9fafae150b0d5fa7821`

## Events For Monitoring

Use `FaucetClaimed` for one row per asset paid:

- `operator`: caller that triggered claim
- `recipient`: wallet funded
- `token`: `address(0)` for ETH, ERC20 address for tokens
- `amount`: raw amount
- `claimedAt`: block timestamp
- `nextClaimAt`: timestamp after which recipient can claim again

Use `FaucetClaimBatch` for one row per claim request:

- `nativeAmount`: ETH drip paid
- `tokenCount`: `0` for ETH-only claim, `>0` for full package claim

Suggested table columns:

`RECIPIENT, TOKEN, AMOUNT, TX_HASH, BLOCK, WHEN, STATUS, NEXT_CLAIM_AT`


## Indexer API

Frontend can poll the latest faucet payouts from the L2 indexer:

```bash
curl 'https://testnet-blockscan.teqoin.io/api/v1/faucet/claims/latest?limit=50'
```

Local server form:

```bash
curl 'http://127.0.0.1:3001/api/v1/faucet/claims/latest?limit=50'
```

Optional filters:

- `limit`: `1` to `500`, default `50`
- `offset`: pagination offset, default `0`
- `order`: `desc` or `asc`, default `desc`
- `recipient`: only claims for one wallet
- `token`: only one token, use `0x0000000000000000000000000000000000000000` for ETH
- `faucetAddress`: override active faucet address if needed

Response rows map directly to the monitoring table:

`recipient, token, amount, txHash, block, when, status, nextClaimAt`

## Useful Calls

```bash
RPC=http://127.0.0.1:8545
FAUCET=0xC19813C768eF259C3d2B0180062813EAd54c9AC2

cast call $FAUCET 'canClaim(address)(bool,uint256)' <recipient> --rpc-url $RPC
cast call $FAUCET 'nextClaimAt(address)(uint256)' <recipient> --rpc-url $RPC
cast call $FAUCET 'tokenDripsLength()(uint256)' --rpc-url $RPC
cast call $FAUCET 'tokenDrip(uint256)(address,uint256,bool)' 0 --rpc-url $RPC
cast call $FAUCET 'nativeAmount()(uint256)' --rpc-url $RPC
cast balance $FAUCET --ether --rpc-url $RPC
```
