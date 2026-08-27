# TeQoin Cannon Integration Verification

Date: 2026-07-11

Status: undeployed audit candidate

## Implemented and verified

- Codec v2 carries deterministic per-block execution envelopes and rejects non-canonical encodings.
- Positional, length-bound execution trace commitments match Rust and Solidity golden vectors.
- Batch trace commitments are scoped to chain ID, batch number, program prestate, local context, trace length, and trace root.
- Authenticated defender/challenger endpoint and midpoint proofs are enforced by `DisputeGame`.
- Cannon-enabled disputes use instruction trace length rather than L2 block count.
- Legacy dispute entrypoints are rejected for Cannon-enabled batches.
- `CannonFaultProofVM` binds a 188-byte Cannon state-v8 witness to the agreed pre-state, forwards the committed local context, and compares the pinned MIPS64 step result with the defender post-state.
- Cannon local and keccak preimage key derivation is implemented in Rust.
- The pinned upstream MIPS64 verifier and Go emulator agree on representative arithmetic, LL/SC, and preimage-read step suites.

## Verification results

- TeQoin Foundry: 85 passed, 0 failed.
- Rust workspace: all unit and documentation tests passed.
- Rust formatting: passed.
- Rust Clippy with warnings denied: passed.
- SequencerFacet/BridgeFacet selector check: 53 unique selectors, 0 collisions.
- Pinned upstream: `ethereum-optimism/optimism@7f91e599c89fa309850f44debcd8ba84b98164e0`.
- Upstream MIPS64 semver: `1.10.1`; state version: `8`.

## Important production boundary

This candidate completes authenticated instruction-trace commitments and canonical MIPS single-step verification wiring. It does **not** yet provide a completed TeQoin fault-proof guest program that independently re-executes the full TeQoin EVM state transition from L1 DA.

Before activation or mainnet deployment, TeQoin still requires:

1. A reproducibly built MIPS64 TeQoin derivation/re-execution guest.
2. An absolute prestate generated from that ELF and governed through a delayed activation process.
3. Oracle-backed loading of L1 DA, trie nodes, code, headers, and chain configuration.
4. Native-versus-MIPS full-batch differential tests against historical TeQoin blocks.
5. Challenger witness/preimage publication and availability operations.
6. External review of the TeQoin guest, dispute integration, storage append, and pinned upstream dependency.

No deployment or diamond cut was performed as part of this work.
