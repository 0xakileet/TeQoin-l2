# Testnet Consensus Freeze: Header V5 and Codec V3

Status: frozen candidate for the TeQoin testnet hard fork.

This specification applies only at and after the hard-fork activation block.
Blocks before activation remain the explicitly identified legacy epoch. Changing
any field order, encoding rule, domain, or limit below requires a new version;
the V5/V3 definitions must not be changed in place after activation.

## Batch Header V5

- Domain preimage: `TEQOIN_BATCH_HEADER_V5`
- Domain hash: `0x2818a98c56a4b0363fe63f146330d89cf2cd8fd57847165803a7a336a6003df5`
- Genesis parent preimage: `TEQOIN_BATCH_GENESIS_V5`
- Genesis parent hash: `0x3ec5525335cc7610dabd12d5c57436c11ff3247073c7fd7843b94fc63582b274`
- `submitBatchBlob` selector: `0x775c17fe`
- Static tuple size: 34 ABI words (`1,088` bytes), plus the 4-byte selector
- Golden header hash: `0x884bbb275af278f1962a4707e317aed51f06db8346ce7ddc8f8ee88a4d4276f1`
- Golden terminal output root: `0xd6f96f13ad5817b2aee12fd64dc12eb46ada68f7000263bd4f1be83c1bc17d9a`

V5 adds and commits both terminal output preimages:

- `l2EndBlockHash`
- `l2MessagePasserStorageRoot`

The output root is:

```text
keccak256(abi.encode(
    bytes32(0),
    postStateRoot,
    l2MessagePasserStorageRoot,
    l2EndBlockHash
))
```

## Fault-Proof Codec V3

- Magic: `TQF3`
- Codec version: `3`
- Derivation version: `1`
- Maximum uncompressed artifact: `16 MiB`
- Maximum blocks: `10,000`
- Maximum transactions: `60,000`
- Maximum withdrawals: `10,000`
- Maximum deposits: `10,000`
- Maximum forced calls: `256`
- Transaction bytes are exact canonical EIP-2718 bytes. Type `0x7e` is reserved
  for deterministic L1-origin deposit and forced-call transactions.
- Unknown versions, trailing bytes, source-order violations, duplicate source
  identities, block gaps, parent gaps, and terminal-root mismatches fail closed.

## Canonical Sources

- Solidity: `mainnet-contracts/src/libraries/LibBatchCommitment.sol`
- Solidity vectors: `mainnet-contracts/test-vectors/commitments-v1.json`
- Solidity normative specification: `mainnet-contracts/spec/COMMITMENTS.md`
- Rust header: `../teqoin-core/crates/commitments/src/lib.rs`
- Rust codec: `../teqoin-core/crates/batch-codec/src/v3.rs`
- Rust L1-first derivation: `../teqoin-core/crates/derivation/src/lib.rs`

## Verification Gate

Run:

```bash
./scripts/verify-testnet-consensus-v5.sh
```

The hard fork must not be scheduled unless this gate passes against the exact
source revisions used to build the execution client, sequencer, and settlement
contracts.
