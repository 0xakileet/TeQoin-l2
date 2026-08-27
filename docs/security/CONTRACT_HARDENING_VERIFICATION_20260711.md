# TeQoin Contract Hardening Verification

Date: 2026-07-11

Deployment status: not deployed.

## Implemented candidate changes

- Append-only batch safety lifecycle storage.
- Explicit `PENDING`, `DISPUTED`, `FINALIZED`, and `INVALIDATED` batch states.
- Canonical per-batch challenge deadline.
- Withdrawal finalization freeze while a source batch is disputed.
- Authenticated DisputeGame-only lifecycle callbacks.
- Fail-closed invalidation of a fraudulent batch and all descendants.
- Exact challenger bond requirement.
- Bisection range redesign with explicit agreed-start and disputed-end roots.
- Strict one-step terminal handling; terminal segments cannot be bisected again.
- FaultProofVM calls restricted to the configured DisputeGame; owner bypass removed.

## Verification results

- Full Foundry suite: 74 passed, 0 failed, 0 skipped.
- Diamond integration suite: 30 passed.
- Fraud-proof security suite: 16 passed.
- Active candidate facet selectors: 58 total, 0 collisions.
- BridgeFacet deployed bytecode: 9,525 bytes.
- SequencerFacet deployed bytecode: 12,710 bytes.
- EIP-170 maximum: 24,576 bytes.
- Storage diff against the preserved pre-candidate snapshot: four fields appended after `daActivationBatch`; no existing AppStorage fields changed.
- Solidity diff whitespace validation: passed for the candidate files.

## Deployment gate

The candidate was intentionally not deployed.

The bisection implementation now tracks boundaries correctly, but midpoint claims are not authenticated against a batch execution-trace commitment. The current FaultProofVM also does not execute canonical EVM steps or verify state witnesses matching the L2 state root.

Deploying and wiring this DisputeGame/FaultProofVM would therefore create the appearance of enforceable fraud proofs without the required cryptographic security. The safe deployment sequence remains blocked until:

1. Batches atomically commit a versioned execution trace root and trace length.
2. Every bisection midpoint includes a Merkle proof against the relevant party's trace commitment.
3. Start and end trace leaves are proven against the committed pre/post roots.
4. The terminal step is verified by a deterministic canonical execution verifier with authenticated state witnesses.
5. Sequencer, Rust codec/Merkle, artifact, challenger, and L1 contracts share tested golden vectors.
6. A forked diamond-cut simulation proves historical storage and selectors remain intact.

The bridge/batch lifecycle candidate can continue through fork simulation, but it should not be cut into the live diamond together with the current simplified fraud-proof contracts.
