# Short-Batch Seal Decision - 2026-08-25

## Decision status

The signed `COMMITMENTS.md` currently says that the exact early-seal decision
must be reproducible by independent derivation. The accepted batch proves that
its own counters and sizes are valid, but it does not contain the rejected next
candidate block. The current implementation therefore cannot prove from L1 DA
alone why that candidate caused an early seal.

Option A was selected and approved on 2026-08-25. The previously approved
`COMMITMENTS.md` hash was
`c33d6b1d68b39a3f86b8d6433088fc3698ab0ff26389748effc82bb4ec37a2d1`.
The approved amended hash is
`1d7c8ec531e5aa57f2db0604d4307704bf62821a0a1eb139e1eb7a3dd91ad1b5`.
Approval is recorded in `docs/testnet-hardfork/SPEC_APPROVALS.md`. This approves
the rule text; deployment remains a separate release gate.

## Option A - Any valid short batch may seal

Rule: a proposer may seal any non-empty batch that satisfies every authenticated
Codec V3, DA, continuity, and configuration bound. A reason code is operational
telemetry only and is not consensus.

Advantages:

- Minimal consensus surface and smallest implementation risk.
- Independent verifiers need only reconstruct and validate accepted L1 DA.
- No dependency on mempool contents or rejected candidate data.
- Cleanly supports operational seals, fork-boundary seals, and recovery.

Trade-offs:

- The proposer controls batch length and may submit one-block batches.
- L1/blob cost and batch-finality overhead can increase.
- The protocol cannot claim maximal batch packing.

Required safeguards:

- Alert on short-batch rate, average block count, DA cost per L2 gas, and reason
  distribution.
- Charge/account real DA cost so pathological short sealing is economically
  visible.
- Keep all forced-inclusion, continuity, and challenge rules independent of
  batch length.

Assessment: **recommended for the current staging fork**. Batch packing is a
producer policy; accepted-state derivation remains deterministic. This is the
most honest rule supported by the current architecture.

## Option B - Commit reason code and rejected measurements

Rule: the batch header commits a typed reason and measurements from the rejected
candidate, such as counts, uncompressed/compressed bytes, blob count, and the
first exceeded limit.

Advantages:

- Better incident evidence and proposer accountability than local logs.
- Small commitment and straightforward cross-language encoding.
- Verifiers can detect inconsistent arithmetic if the witness is published.

Trade-offs:

- A reason code and measurements are claims, not proof.
- User-transaction selection is proposer-controlled, so the proposer can build
  an unnecessarily large rejected candidate.
- L1 cannot inspect blob contents directly to validate these measurements.
- Adds consensus fields without satisfying independent reproducibility.

Assessment: useful telemetry, but **not sufficient as the consensus fix**. It
must not be described as verifier-proven unless the full witness and a
deterministic selection rule are added.

## Option C - Verifier-recomputed breach from L1-published data

Rule: publish enough rejected-candidate data for an independent verifier to
recompute the exact bound breach, and define one canonical candidate-selection
algorithm.

Advantages:

- Strongest accountability and directly satisfies the current Section 11.6
  wording.
- A verifier can prove the precise boundary condition from public data.

Trade-offs:

- Publishing rejected transactions/receipts consumes additional L1 DA.
- A deterministic mempool/user-transaction selection rule is not available
  today and would materially enlarge consensus.
- The current implementation rebuilds the rejected height as the next batch's
  first block, where forced-lane semantics can change the payload. The rejected
  candidate therefore is not necessarily the eventual canonical block.
- More codec fields, lifecycle states, failure modes, vectors, and fraud-proof
  inputs are required.

Production-safe refinement:

1. Treat deposits and the forced FIFO prefix as the mandatory, L1-derivable
   portion of the block.
2. Trim optional user transactions to the current batch's residual capacity.
3. Permit a capacity seal only when the mandatory prefix cannot fit the current
   batch but fits a fresh one-block batch.
4. Derive that mandatory prefix independently from authenticated L1 data.

Assessment: strongest eventual design, but it is a separate consensus feature,
not a small Phase-1 patch.

## Recommendation

Approve Option A for the staging/testnet hard fork and amend Section 11.6 to
state that short sealing is a bounded proposer policy while all accepted-batch
bounds remain consensus-enforced. Track the refined Option C as a later
maximal-packing/accountability upgrade if protocol economics require it.

Option B may be retained as non-consensus observability, but it should not be
used to claim independent proof.

## Activation at genesis

The complete staging path now represents genesis activation explicitly:

- activation marker `0` maps to immutable parent block `0` and first governed
  execution block `1`;
- checkpoint schema V5 contains genesis values and forbids a legacy epoch;
- the producer does not reauthenticate block zero as an Engine payload;
- Geth accepts block one without requiring a synthetic block-zero envelope;
- the release manifest cross-binds genesis, checkpoint, component, role, and
  approved-spec identities;
- the fixed replay registry is reserved in genesis with nonce `1`.

The legacy schema remains readable and still requires activation exactly at
terminal block plus one. The genesis-active implementation is verified locally
but has not been deployed to private testnet-2.

## Regression status

- Accepted short-batch validity and capacity paths: covered by candidate seal,
  Header V5, Codec V3, Solidity, and L1-first verifier suites.
- Configuration, continuity, forced progress, DA, codec, and trace commitments:
  covered by the cross-component consensus suites.
- Genesis block zero/one boundary and no-parent behavior: covered in TypeScript
  and Geth.
- Legacy fields, inherited cursors, wrong replay allocation, and activation gaps:
  rejected by checkpoint tests.
- Nonzero legacy activation remains constrained to `terminal + 1`.
- Repeated short-seal economic monitoring remains an operations gate for the
  staging rehearsal rather than a consensus blocker.
