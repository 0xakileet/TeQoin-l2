# Testnet Hard Fork Phase 1 - Implementation Verification

Date: 2026-08-25

## Decision

Phase 1 is implemented and passes the available local, isolated-chain, and
cross-language verification gates. It has **not** been deployed, activated, or
used to restart the live testnet. No live service or chain configuration was
changed during this work.

This is ready for a controlled deployment rehearsal, not unconditional
production activation. The remaining blockers are listed below.

## Approved specification baseline

The signed documents were treated as immutable. Their hashes remain:

| Document | SHA-256 |
| --- | --- |
| `mainnet-contracts/spec/COMMITMENTS.md` | `1d7c8ec531e5aa57f2db0604d4307704bf62821a0a1eb139e1eb7a3dd91ad1b5` |
| `mainnet-contracts/spec/L1_ORIGIN_LIMITS_CHANGE_REVIEW.md` | `24a743e74e1f18d013d652ab2c782c47b52a26698b2360631472c625fdec46e4` |

## Implemented components

### L1 contracts

- `SystemConfig` V4 snapshots derivation-critical values under the V4 domain.
- Configuration changes are scheduled by activation batch and resolved
  historically by batch number.
- Count, gas, forced-call, block-gas, block-time, drift, origin-lag, codec, and
  DA parameters are committed by version and hash.
- The joint gas invariant is enforced atomically: two maximum forced calls must
  fit in the origin gas budget, and the origin budget must fit in the L2 block
  gas limit.
- Unsafe decreases of queued-work limits are rejected.
- `SequencerFacet` resolves the historical configuration, verifies its hash,
  enforces Header V5/Codec V3 limits, checks same-height L1-origin hash identity,
  checks bounded origin lag, and binds the origin to Ethereum `blockhash`.
- `ForcedInclusionFacet` consumes the historical configuration applicable to
  the submitted batch instead of an independent constant.

Primary files:

- `mainnet-contracts/src/governance/SystemConfig.sol`
- `mainnet-contracts/src/interfaces/ISystemConfig.sol`
- `mainnet-contracts/src/facets/SequencerFacet.sol`
- `mainnet-contracts/src/facets/ForcedInclusionFacet.sol`

### Rust core and verifier

- Raw L1 execution headers and EIP-1186 account/storage proofs are verified
  against the authenticated state root.
- SystemConfig V4 snapshots are decoded and checked against the expected
  version/hash.
- Header V5, Codec V3, and batch-capacity classification are exposed through
  native FFI.
- The standalone L1-first verifier validates reconstructed candidate artifacts
  without trusting the sequencer's local artifact database.

Primary files:

- `../teqoin-core/crates/l1-proof/src/lib.rs`
- `../teqoin-core/crates/derivation/src/lib.rs`
- `../teqoin-core/crates/batch-codec/`
- `tools/l1-v5-verifier/src/main.rs`

### Sequencer producer

- Post-fork timestamps, randomness, parent beacon root, and L1 origin are
  derived from the authenticated L1 header; wall-clock construction remains
  only on the explicitly legacy path.
- Engine requests carry the authenticated config envelope.
- A tentative block is previewed using exact raw transactions, receipts,
  execution results, roots, Codec V3 encoding, zstd compression, and blob/KZG
  construction before it can become canonical.
- Exact fit checks are persisted immutably.
- Capacity crossing seals the previous valid prefix; a single block that cannot
  fit is fatal rather than silently oversized.
- An unreleased seal blocks further production, including stale seals behind a
  subsequently observed head.
- Submission confirmation and seal release occur transactionally.

Primary files:

- `src/services/l1-origin-derivation.service.ts`
- `src/services/system-config-proof.service.ts`
- `src/services/candidate-batch-v5-builder.ts`
- `src/services/candidate-batch-seal-coordinator.ts`
- `src/database/candidate-settlement.repository.ts`
- `src/engine/engine-api-client.ts`
- `src/services/block-builder.service.ts`
- `src/services/sequencer-manager.service.ts`

### Execution client

- Type `0x7e` L1-origin transactions are implemented and consensus validated.
- Deposits and forced calls are deterministic, ordered, gas-limited, and
  globally replay-protected.
- The fixed replay-registry address is reserved with nonce 1 in the candidate
  genesis template and validated by tests.
- Missing, stale, malformed, or wrong-hash authenticated config envelopes fail
  closed.
- Accepted envelopes are persisted for restart/replay.
- Engine payload building receives the authenticated L1 beacon root and
  consensus parameters.
- Preview mode returns exact payload, receipts, execution results, and roots
  without canonicalizing the tentative block.

Primary files:

- `../teqoin-geth/core/types/l1_origin_tx.go`
- `../teqoin-geth/core/types/teqoin_config_envelope.go`
- `../teqoin-geth/core/state_transition.go`
- `../teqoin-geth/core/rawdb/accessors_teqoin.go`
- `../teqoin-geth/eth/catalyst/teqoin_config.go`
- `../teqoin-geth/miner/payload_building.go`
- `../teqoin-geth/teqoin-rollout/genesis.l1fee.template.json`

## Verification results

| Gate | Result |
| --- | --- |
| Signed-spec SHA-256 verification | Pass; both approved hashes unchanged |
| TypeScript compile (`npm run build -- --pretty false`) | Pass |
| Candidate sealing scenarios | Pass; 16 assertions |
| Persistent fit/seal/lifecycle repository scenarios | Pass; 25 assertions on a disposable database |
| Engine authenticated consensus envelope | Pass |
| L1-origin pipeline | Pass |
| Candidate Blob recovery | Pass; 18 scenarios |
| Codec V3 builder | Pass; positive path plus 3 negative cases |
| Candidate Header V5 builder | Pass; 22 positive assertions plus 5 negative cases |
| Header V5 FFI | Pass; 17 assertions |
| Hard-fork foundation suite | Pass; 158 assertions |
| Genesis-active checkpoint/manifest suite | Pass; 24 positive and adversarial scenarios |
| L1-first verifier foundation | Pass; 13 assertions |
| Blob lifecycle and fee-shadow persistence | Pass on a disposable database |
| L1 Blob verifier negative checks | Pass |
| L1-origin V1 cross-language golden vector | Pass |
| Blob artifact construction | Pass; 350 KiB artifact across 3 blobs |
| Type-3 transaction serialization | Pass; 388,045 bytes across 4 blobs |
| Isolated candidate Blob E2E | Pass; real type-3 transaction, local candidate L1/L2, 28 builder and 23 independent-verifier assertions |
| Solidity format and Foundry suite | Pass; 311 tests, 0 failures, including fuzz and stateful invariants |
| Rust workspace format/test/clippy | Pass |
| Standalone Rust verifier format/test/clippy | Pass; 3 tests |
| TeQoin geth consensus tests | Pass |
| Genesis-active Geth boundary | Pass; block 1 accepted without a synthetic block-zero envelope |
| Full geth `miner` package | Pass |
| Full geth Catalyst package excluding fixed-port upstream test | Pass |
| Gitleaks TeQoin-authored geth range | Pass; 0 findings |

The isolated Blob rehearsal used temporary state only. Its final artifacts were
written below `/tmp/teqoin-blob-rehearsal.BCBwMz`; they are evidence from this
run, not a production DA archive.

## Geth suite qualifications

The complete upstream geth repository was attempted, but two environmental
upstream gates could not be represented as clean TeQoin failures:

- `core/TestLowDiffLongChain` exceeded the 10-minute job limit while performing
  heavy filesystem sync work.
- `eth/catalyst/TestSimulatedBeaconSendWithdrawals` requires
  `127.0.0.1:8545`, which is occupied by the live local node.

All TeQoin consensus tests, `core/types`, `core/rawdb`, the full `miner`
package, and Catalyst with only that fixed-port upstream test excluded passed.
The two qualified upstream gates must run in isolated CI before release.

## Remaining production blockers

### 1. Beacon-finality authentication

The producer now has a fail-closed Helios finality boundary that accepts only a
versioned, in-sync light client with a non-zero verified checkpoint and
cross-checks its finalized execution payload against the ordinary execution
RPC. Ten positive/negative boundary scenarios pass. The pinned Helios `0.11.1`
source build is reproducible under its documented canonical build path.
Production activation still requires an independently approved recent Sepolia
checkpoint and a live sync/restart rehearsal. The ordinary execution RPC label
is rejected in candidate Blob mode.

### 2. Short-batch proposer policy

The approved Section 11.6 treats a short seal as a proposer policy lever, not a
validity claim. Verifiers enforce every accepted-batch bound but do not require
proof of why a proposer ended a batch early. This is safe for the
single-proposer staging model because short sealing only wastes DA and delays
settlement; forced-inclusion deadlines and the L1-origin lag bound remain
enforced. It is a documented decentralization limitation and must be revisited
before proposer rotation can make short-seal griefing external to the proposer.

### 3. Controlled activation has not happened

The following remain intentionally undone:

- deploy SystemConfig V4/facets;
- execute the diamond cut;
- generate and independently approve the genesis-active checkpoint;
- initialize and independently reproduce the candidate genesis, including the replay registry;
- enable the authenticated Engine path on all production nodes;
- require Blob DA from the first post-fork batch;
- run rollback and disaster-recovery rehearsals against copied production-like
  state.

### 4. Key remediation

One historical private key found in Git history is retired and has no current
protocol role. The EIP-7702 delegation on Sepolia testnet-1 administrator
`0x905179aA177fD8727ce67479Fb562f2472704b31` was confirmed intentional. Its
owner roles are still being rotated because automatic value forwarding makes
admin gas funding unreliable. The staging manifest rejects this retired
testnet-1 administrator and every EIP-7702 delegated role. See
`docs/security/GITLEAKS_TRIAGE_20260825.md` and
`docs/security/DEPLOYER_EIP7702_INCIDENT_20260825.md`.

### 5. Archive durability

Both cold archives and their SHA-256 manifests were revalidated. The Storage Box
destination is still pending, so they remain single-host artifacts and no local
source has been deleted. See
`docs/operations/OFF_HOST_ARCHIVE_TRANSFER_20260825.md`.

## Activation gate

Do not activate the fork until all of these are true:

1. Beacon finality is independently authenticated.
2. The approved short-batch policy is carried unchanged into every release artifact.
3. The actual SystemConfig V4 snapshot and activation schedule are deployed and
   independently read back.
4. The real candidate genesis/state migration reserves the replay registry with
   nonce 1, empty code, empty storage, and zero balance.
5. Producer, verifier, execution client, and L1 settlement all pass the same
   frozen acceptance corpus.
6. Isolated CI completes the two qualified upstream geth tests.
7. The retired testnet-1 administrator is absent from staging and its transferable testnet-1 owner roles are rotated.
8. A signed checkpoint, rollback package, monitoring, and off-host backup are
   independently reviewed before the maintenance window.
