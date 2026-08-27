# Genesis-Active Implementation Verification

Date: 2026-08-25

## Decision

The phase-1 genesis-active foundation is implemented and passes the available
local cross-component gates. Activation marker `0` is now handled explicitly:
block `0` is the immutable activation parent and block `1` is the first
rule-active execution block and first candidate-batch block.

This work did not deploy contracts, start a staging chain, alter the live
testnet, rotate roles, or clear any EIP-7702 delegation. It is ready for private
testnet-2 preparation, subject to the release blockers below.

## Approved specifications

The implementation was verified against the approved documents without
changing either file:

| Document | Approved and observed SHA-256 |
| --- | --- |
| `mainnet-contracts/spec/COMMITMENTS.md` | `1d7c8ec531e5aa57f2db0604d4307704bf62821a0a1eb139e1eb7a3dd91ad1b5` |
| `mainnet-contracts/spec/L1_ORIGIN_LIMITS_CHANGE_REVIEW.md` | `24a743e74e1f18d013d652ab2c782c47b52a26698b2360631472c625fdec46e4` |

## Implemented behavior

- Checkpoint schema `teqoin.testnetHardforkCheckpoint.v5` commits the exact
  genesis document, block-zero header/state fields, SystemConfig proof,
  Helios-authenticated L1 boundary, message-passer proof, and replay-registry
  allocation.
- Genesis-active checkpoints reject every legacy-epoch field, inherited
  deposit cursor, activation gap, or synthetic parent.
- Legacy V4 checkpoints remain readable only for testnet-1 transition history.
- Sequencer activation arithmetic no longer underflows at marker `0`.
- Candidate construction begins at block `1`; immutable block `0` is not sent
  through Engine payload authentication.
- TeQoin Geth permits block `1` without a previous TeQoin envelope when rules
  are active from genesis and requires the envelope on subsequent parents.
- A signed staging manifest cross-binds chain identity, genesis, checkpoint,
  approved specs, component revisions, artifacts, contracts, and separated
  public role addresses.
- Manifest verification rejects testnet-1 chain ID `420377`, duplicate roles,
  path traversal, changed specification hashes, the retired testnet-1
  administrator, and any EIP-7702 delegated protocol role.
- Public Helios build instructions now state the canonical target path required
  to reproduce the approved binary hash.

## Verification results

| Gate | Result |
| --- | --- |
| Repository whitespace/error check | Pass (`git diff --check`) |
| Approved specification hashes | Pass; byte-for-byte approved values |
| TypeScript build | Pass |
| Genesis-active checkpoint/manifest | Pass; 24 scenarios |
| Hard-fork foundation | Pass; 158 assertions |
| Engine consensus envelope | Pass |
| Candidate seal coordinator | Pass; 16 assertions |
| Header V5 FFI | Pass; 17 assertions |
| Rust/TypeScript L1-origin golden vector | Pass |
| L1-first V5 verifier foundation | Pass; 13 assertions |
| Sequencer Foundry suite | Pass; 94 tests, 0 failures, 0 skipped |
| Rust workspace | Pass; all workspace crates and doc tests |
| Geth TeQoin Catalyst tests | Pass |
| Geth TeQoin core tests | Pass |
| Geth TeQoin params tests | Pass |
| Geth rollout genesis tests | Pass |
| Geth formatting | Pass |

The broad upstream Catalyst suite also contains a fixed-port test that binds
`127.0.0.1:8545`. That port is occupied by the live local node, so the focused
TeQoin gates were run without interrupting production-like services. The full
upstream suite remains an isolated-CI release gate.

## EIP-7702 review

Sepolia account `0x905179aA177fD8727ce67479Fb562f2472704b31`
has an intentional EIP-7702 smart-account delegation that forwards received
value. The owner confirmed the behavior and beneficiary, so the earlier
compromise classification is withdrawn. The account is still excluded from
staging and mainnet roles because automatic forwarding makes administrative gas
funding unreliable. Its testnet-1 roles are being rotated and independently
verified. The review is recorded in
`docs/security/DEPLOYER_EIP7702_INCIDENT_20260825.md`.

## Staging release blockers

1. Assign a unique private testnet-2 chain/network ID and freeze the final
   genesis document.
2. Create fresh, separated Safe, guardian, deployer, sequencer, Blob submitter,
   relayer, finalizer, watcher, and checkpoint identities.
3. Approve a current Helios weak-subjectivity checkpoint under the documented
   governance procedure and rehearse stale-checkpoint failure.
4. Generate, independently verify, and sign the V5 genesis checkpoint.
5. Deploy candidate contracts, reproduce artifacts, and produce the signed
   staging deployment manifest.
6. Verify block `1`, restart/replay, Blob DA from batch one, forced inclusion,
   withdrawal safety, monitoring, and rollback on the isolated staging chain.
7. Rotate every transferable testnet-1 role held by the retired delegated
   administrator.
8. Complete the off-host archive copy when the Storage Box destination is
   supplied.

## Residual engineering note

The current genesis generator canonicalizes and hashes the complete allocation
in memory. This is suitable for the planned private staging genesis. A large
state-snapshot regenesis must replace that operation with a deterministic
streaming digest before mainnet-scale use.
