# TeQoin Core Production Readiness Review

Date: 2026-05-22
Scope: `/data/TeQoin/teqoin-core`

## Current Status

The Rust core is in good shape for controlled integration behind a feature flag or fallback path. It is not yet complete enough to be the only live consensus/bridge implementation without additional CI, fuzzing, and operational guardrails.

## Verification Completed

- `npm run fmt:check`: passed
- `npm test`: passed
- `npm run lint`: passed
- `cargo test --workspace --release`: passed
- `npm run build`: passed
- `npm audit --audit-level=moderate`: passed with 0 vulnerabilities
- `cargo tree -d`: reviewed duplicate dependencies; only expected transitive duplicates were found
- Node/FFI compatibility smoke test: passed
- Deep JS-vs-Rust Merkle compatibility test: passed

## Deep Compatibility Results

The deep check verified:

- Rust Merkle roots match the current JS `merkletreejs` path with `sortPairs: true`.
- Rust proofs match JS proofs for tree sizes: 1, 2, 3, 4, 5, 7, 8, 9, 16, 31, 32, 33, 100, 777, 2000.
- Full `uint256` max value parses correctly.
- Invalid B256/address/overflow amount inputs are rejected.
- FFI `ecrecover` matches ethers-generated signatures.
- Brotli and zstd compression/decompression roundtrip correctly.

## Production Strengths

- Workspace is split cleanly into `types`, `merkle`, `compression`, `crypto`, and `ffi` crates.
- Merkle implementation matches current L1 proof behavior: sorted pairs and `abi.encodePacked(withdrawalId, token, recipient, amount)` leaf semantics.
- FFI API now documents that `proofRaw` is not ABI-encoded and that callers should ABI-encode the proof array.
- Full `U256` parsing is supported over FFI.
- Compression supports both compress and decompress paths.
- Crypto has real recoverable-signature tests, not placeholder tests.
- Release build succeeds.

## Remaining Production Gaps

1. No CI pipeline yet.
   Required checks should be mandatory before merge/deploy:
   - `npm ci`
   - `npm run fmt:check`
   - `npm test`
   - `npm run lint`
   - `cargo test --workspace --release`
   - `npm run build`
   - JS/Rust Merkle compatibility test

2. No fuzz/property testing yet.
   Add fuzzing for:
   - Merkle tree root/proof equivalence vs JS or known vectors
   - FFI parsing boundaries
   - compression/decompression malformed input
   - ecrecover invalid signatures and recovery IDs

3. No benchmark baselines committed.
   Add benchmarks for:
   - root-only tree build
   - root + all proofs
   - 100, 1k, 10k, 100k withdrawals
   - compression on realistic batch payloads

4. FFI has no stable versioned API contract.
   Add API docs and semantic versioning rules before backend/sequencer depend on it.

5. Runtime integration should be feature-flagged.
   Sequencer should use Rust only with fallback to existing JS path until enough live-shadow verification exists.

6. No shadow-mode verifier yet.
   Before switching production, calculate JS and Rust roots/proofs side-by-side for live batches and alert on any mismatch.

7. Supply-chain hardening is incomplete.
   `cargo-audit` and/or `cargo-deny` are not installed on this host. Add them in CI or install locally.

8. Large input safety limits are not enforced at FFI boundary.
   Add max withdrawal count and max compressed/decompressed buffer sizes to avoid accidental memory blowups.

## Recommended Deployment Path

1. Keep current JS path as the source of truth.
2. Add Rust core as optional dependency in sequencer.
3. Enable shadow mode:
   - JS builds Merkle root/proofs normally.
   - Rust computes the same root/proofs.
   - If mismatch, log and disable Rust for that batch.
4. Run shadow mode for several days under live traffic.
5. Switch root/proof generation to Rust with JS fallback.
6. Only after stable operation, remove JS dependency from hot path.

## Production Verdict

Ready for: controlled integration, benchmarks, and shadow-mode live verification.

Not yet ready for: replacing the live sequencer Merkle/proof path without fallback.
