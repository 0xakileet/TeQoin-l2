# TeQoin Cannon Derivation Specification

Status: draft production specification

Version: `teqoin-fp-derivation-v1`

Pinned Cannon upstream: `ethereum-optimism/optimism@7f91e599c89fa309850f44debcd8ba84b98164e0`

FPVM architecture: MIPS64, state version 8

## Security objective

Given only finalized Ethereum L1 data, a canonical TeQoin chain configuration, an agreed L2 pre-state, and a claimed L2 batch output, every independent verifier must derive exactly the same:

- ordered L2 blocks;
- ordered transactions within each block;
- receipts and logs;
- intermediate and final state roots;
- withdrawals root;
- Cannon program exit status;
- MIPS64 instruction trace and terminal state commitment.

No local sequencer database, unsigned object-store artifact, trusted L2 RPC response, or local file may be part of the consensus input.

## Current codec-v1 incompatibility

The current batch codec contains a batch range, one timestamp, pre/post roots, aggregate transaction and withdrawal roots, and a flat ordered transaction list. It does not encode transaction-to-block boundaries or all EVM block-context fields.

Codec v1 is therefore insufficient for independent deterministic re-execution and must not be accepted by the Cannon fault-proof program.

## Canonical L1 inputs

The fault-proof program input commitment binds:

1. L1 chain ID.
2. Finalized L1 origin block hash and number.
3. L1 diamond address.
4. L1 batch submission transaction hash.
5. Blob versioned hashes or calldata commitment.
6. Canonical uncompressed codec-v2 batch hash and byte length.
7. TeQoin L2 chain ID (`420377`).
8. TeQoin chain configuration hash.
9. Agreed L2 parent block hash and state root.
10. Claimed final L2 block hash and state root.
11. Fault-proof program prestate hash.
12. Derivation and codec version identifiers.

## Required codec-v2 block envelope

Every L2 block in the batch must encode:

- block number;
- parent hash;
- timestamp;
- coinbase/fee recipient;
- gas limit;
- gas used claim;
- base fee per gas;
- `prevRandao`/mix hash;
- extra data;
- parent beacon block root when active;
- withdrawal list when active;
- ordered raw signed transactions;
- claimed transaction root;
- claimed receipt root;
- claimed logs bloom;
- claimed post-state root.

The program recomputes all derivable claims and rejects a mismatch.

## Historical block hashes

`BLOCKHASH` requires canonical hashes for up to 256 ancestor blocks. These are served through authenticated preimages. The program must verify each supplied header hash and parent linkage before exposing it to EVM execution.

## Pre-state model

The agreed pre-state is an Ethereum Merkle Patricia Trie root. Trie nodes, contract code, and other large values are requested by hash through the preimage oracle. The program verifies every preimage against its key before use.

Local-key inputs are scoped by a context hash binding the game, batch, chain, derivation version, and program prestate. They must never be reusable across unrelated games.

## Program execution

The MIPS64 guest program:

1. Reads boot inputs from local preimage keys.
2. Fetches the canonical L1 batch transaction and blob sidecars/preimages.
3. Verifies blob versioned hashes and the on-chain DA commitment.
4. Reconstructs and decompresses canonical batch bytes.
5. Decodes codec v2 and rejects non-canonical encodings.
6. Loads the agreed L2 pre-state through hash-keyed preimages.
7. Replays every block using TeQoin's pinned geth transition rules and chain configuration.
8. Recomputes transaction, receipt, withdrawal, block, and state roots.
9. Exits `VALID` only when the computed terminal output equals the claimed output.

## Execution-trace commitments

The dispute game commits Cannon VM state hashes, not raw EVM state roots. A trace claim is scoped by:

`keccak256("TEQOIN_CANNON_TRACE_V1" || chainId || batchNumber || programPrestate || localContext || traceLength || traceRoot)`

Every challenged midpoint must be proven against the relevant party's committed trace. The terminal instruction is resolved by the pinned MIPS64 single-step verifier and preimage oracle.

## Fail-closed versioning

- Unknown codec, derivation, chain-config, MIPS-state, or prestate versions are rejected.
- Codec v1 batches cannot enter the Cannon dispute path.
- A batch without a non-zero program prestate, trace commitment, and local context cannot be challenged or finalized under Cannon rules.
- Program/prestate upgrades require delayed governance and a new activation batch.

## Deployment gates

1. Codec-v2 golden vectors match Rust, TypeScript, native Go, and MIPS guest decoding.
2. Native TeQoin re-execution matches the live geth state root on historical test vectors.
3. Native and MIPS guest executions produce identical output and instruction-trace commitments.
4. Go MIPS emulator and on-chain MIPS64 verifier agree for valid, invalid, fuzzed, and preimage-reading steps.
5. Independent reconstruction succeeds using L1 and beacon data only.
6. Reorg, malformed blob, missing preimage, wrong chain config, and wrong prestate tests fail closed.
7. External auditors review the pinned upstream diff and all TeQoin-specific derivation code.
