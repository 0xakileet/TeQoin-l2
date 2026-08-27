# TeQoin Contract Production-Readiness Review

Review date: 2026-07-11

Scope:

- `sequencer/src/contracts/diamond/facets/BridgeFacet.sol`
- `sequencer/src/contracts/diamond/facets/SequencerFacet.sol`
- `sequencer/src/contracts/diamond/libraries/LibAppStorage.sol`
- `sequencer/src/contracts/fraudproof/BondManager.sol`
- `sequencer/src/contracts/fraudproof/ChallengePeriod.sol`
- `sequencer/src/contracts/fraudproof/DisputeGame.sol`
- `sequencer/src/contracts/fraudproof/FaultProofVM.sol`
- `sequencer/src/contracts/fraudproof/SequencerFacetV3.sol`
- `/data/TeQoin/docs/security/EXTERNAL_AUDIT_FINDINGS.md`

## Executive verdict

The active L1 diamond bridge/batch foundation is suitable for continued controlled testnet operation after normal operational safeguards. It is not ready for permissionless mainnet value.

The fraud-proof subsystem is not production-ready and is not a full EVM fault-proof system. Passing Foundry tests demonstrate expected behavior of the current simplified model; they do not prove soundness against canonical TeQoin/Ethereum execution.

## Critical production blockers

### FP-01: Bisection state model is unsound

`DisputeGame.respondBisection()` updates a shared range from two midpoint claims but does not retain authenticated lower and upper boundary roots for both parties. At a one-step range, the midpoint can equal `rangeStart`, and `resolveDispute()` uses `defenderClaim`, which may be a midpoint/root from the wrong boundary.

Impact: a real multi-step dispute can stall, resolve against the wrong post-state, or fail to represent the disputed transition.

Required remediation: redesign disputes around explicit segment endpoints, per-party trace commitments, authenticated midpoint proofs, terminal-step pre/post roots, and adversarial bisection tests across odd/even trace lengths.

### FP-02: FaultProofVM commitments are incompatible with canonical L2 state roots

`FaultProofVM._hashAccountStates()` computes `keccak256(abi.encode(accounts, storage))`. This is not a Merkle Patricia Trie root, Verkle commitment, or any canonical TeQoin execution-state root.

Impact: a proof cannot soundly connect supplied account/storage arrays to the committed L2 state.

Required remediation: implement a deterministic derivation/execution VM with authenticated state witnesses and preimages matching the L2 state commitment scheme.

### FP-03: ERC-20 proofs are unauthenticated

The ERC-20 transition helpers compare before/after values and require the same supplied slot on both sides, but they do not prove that the slot is the token's canonical balance or total-supply slot, nor that it belongs to the committed world state.

Impact: fabricated storage tuples can satisfy the local arithmetic checks.

Required remediation: remove token-layout assumptions from the security boundary. Verify actual VM execution against authenticated state witnesses.

### FP-04: Generic EVM execution is unsupported

`_verifyStorageWrite()` always rejects. Arbitrary contract execution, gas, call frames, logs, creation, precompiles, and state changes cannot be verified.

Impact: the system cannot enforce correctness for a general EVM L2.

Required remediation: complete the independent L1-first derivation verifier, then implement a deterministic FPVM/step proof and on-chain resolution path.

### GOV-01: Single-key administration remains a mainnet blocker

Diamond cuts, sequencer membership, DA policy, bridge pause/configuration, dispute wiring, bond policy, and watchtower membership depend on owner-controlled actions without an enforced timelock in these contracts.

Required remediation: audited multisig, delayed governance executor, emergency council with narrowly scoped pause powers, on-chain change events, and rehearsed key-compromise procedures.

## High-risk findings

### FP-05: Owner can call FaultProofVM directly

`onlyDisputeGame` permits `disputeGame || owner`. Direct owner calls do not directly invalidate a batch, but this weakens the verifier trust boundary and complicates auditability.

Recommendation: permit only the configured DisputeGame after one-time wiring; use a separately governed upgrade path.

### FP-06: Watchtower confirmations are not cryptographic proofs

Registered watchtowers can reduce challenge periods after checking only that a batch exists. Existing confirmations remain after watchtower removal.

Recommendation: do not use these attestations to shorten mainnet safety windows until confirmations bind signer, batch commitment, DA commitment, derivation version, and verification result under threshold/committee rules with revocation semantics.

### BR-01: Public single-withdrawal queueing allows third-party L1 gas griefing

`queueWithdrawalV3()` is permissionless. A valid withdrawal can be queued by anyone, which is functionally safe but lets third parties choose queue timing and start the stored challenge expiry. This must be an explicit protocol decision.

Recommendation: document permissionless queueing or restrict it to authorized relayers while preserving user escape hatches.

### BR-02: Invalid batch propagation is local, not recursive

The bridge blocks withdrawals for the directly invalidated batch. Because state commitments are chained, descendants of a fraudulent batch are also suspect, but `batchInvalidated` does not automatically invalidate descendants.

Recommendation: define canonical invalidation/fork-choice semantics and block finalization for all descendants until a valid replacement chain is established.

### BR-03: An active batch dispute does not automatically stop withdrawal finalization

`DisputeGame.startDispute()` records a dispute, but BridgeFacet finalization checks only the individual withdrawal's `challenged` flag and the batch's final `batchInvalidated` flag. The current DisputeGame does not mark every withdrawal in the disputed batch as challenged, and enumerating all withdrawals on-chain would not scale.

Impact: a withdrawal can reach its expiry and finalize while its source batch is still under dispute.

Recommendation: store batch-level dispute/finality state in the diamond and make `finalizeWithdrawal()` require that the source batch is finalized and has no active dispute. Dispute start/resolution must update this state atomically through authenticated calls.

### FP-07: Dispute start is not bounded by the batch challenge window

`startDispute()` verifies batch existence and bond conditions but does not enforce a deadline derived from the batch timestamp/challenge policy.

Impact: historical batches can remain challengeable indefinitely, while bridge withdrawals use a finite finalization window. The two safety models are inconsistent.

Recommendation: define one canonical batch challenge deadline and enforce it in both dispute creation and withdrawal finalization.

### CP-01: Dynamic challenge size tiers are not token-aware

ChallengePeriod compares the raw withdrawal amount against `1 ether` and `100 ether`, while BridgeFacet passes amounts for both native ETH and ERC-20 tokens. A 6-decimal stablecoin and an 18-decimal token with the same economic value receive different size classifications.

Impact: large-value withdrawals can receive the minimum challenge period because their raw token units appear small.

Recommendation: remove token-value-dependent shortening until a manipulation-resistant token/risk configuration exists, or pass an explicit token risk tier configured through delayed governance. Never use a spot price oracle directly for this security decision.

### DA-01: DA can be administratively disabled

The owner can set `requiredDaMode` back to none. This is useful during testnet recovery but is incompatible with a trust-minimized production promise.

Recommendation: place DA activation/deactivation behind timelock and define an irreversible or delayed production activation policy.

### SEQ-01: Rotation membership lookup is linear

Both active facets iterate `activeSequencers`. Large signer sets can make submissions or queueing too expensive.

Recommendation: append an `isActiveSequencer` mapping in a storage-safe upgrade and preserve the array for enumeration.

## Resolved or partially resolved external audit findings

| Audit item | Current status |
|---|---|
| C-01 broken bisection | Open; core redesign required. |
| C-02 incompatible state hash | Open; core FPVM/state witness redesign required. |
| C-03 wrong terminal post-state | Open; current `defenderClaim` is not a sound terminal boundary commitment. |
| C-04 excess bond payment | Patched in authoritative working tree with exact bond amount; not yet a deployed production guarantee. |
| C-05 ERC-20 slot keys | Open; arithmetic-only helpers remain unauthenticated. |
| C-06 anchor uses post-state as tx root | Fixed in active `diamond/facets/SequencerFacet.sol`; still present in legacy prototype `fraudproof/SequencerFacetV3.sol`. |
| H-01 generic storage writes rejected | Intentional limitation; still a production blocker. |
| H-02 owner can verify step | Open. |
| H-03 excess bond handling | Patched in authoritative working tree; deployment and regression tests still required. |
| H-04 watchtower confirmation trust | Open by design; cannot be treated as validity proof. |
| M-01 no timelock | Open. |
| M-03 stats underflow | Defensive guard added in authoritative working tree. |
| M-05 nonexistent batch confirmation | Guard added in authoritative working tree. |
| L-01 missing events | Partially patched in BondManager/ChallengePeriod; broader governance events remain to review. |

## Storage-layout review

The additions in `LibAppStorage.AppStorage` are appended after the original fields. `Withdrawal.challengeExpiry` is appended after existing withdrawal fields, and DA fields are appended to `StateCommitmentData`. This is structurally consistent with append-only diamond storage evolution.

This is not sufficient evidence for a mainnet cut. Before every deployment, compare compiler-generated storage layouts from the exact old and new commits and run a fork test that reads and writes historical withdrawals, batches, sequencers, and configuration through the upgraded diamond.

## DA and active facet assessment

The active `SequencerFacet.sol` binds supplied blob hashes to transaction `blobhash(i)`, rejects missing and extra blobs, stores DA mode/commitment/data hash/size, and can enforce DA after an activation batch. The Foundry integration suite covers activation boundaries and blob mismatch cases.

Remaining production requirements include durable type-3 transaction lifecycle handling, independent beacon/L1 reconstruction, finality/reorg handling, permanent policy governance, blob fee limits, multi-blob capacity limits, and monitored fail-closed behavior.

## Bridge assessment

Positive properties:

- Deposit IDs include a monotonic diamond nonce.
- ERC-20 deposits account for fee-on-transfer tokens using actual received balance.
- Withdrawal roots are bound to batch numbers.
- Queue proofs use a domain-distinct double hash for V3 batches.
- Finalization uses checks-effects-interactions and SafeERC20.
- Directly invalidated batches cannot finalize their withdrawals.
- Challenge expiry is stored at queue time for new withdrawals.

Production gaps:

- descendant invalidation/fork-choice semantics;
- governance/timelock and emergency authority design;
- liquidity insolvency monitoring and withdrawal reservation accounting;
- formal leaf encoding/version specification shared by Solidity, Rust, and TypeScript;
- fork tests covering every legacy-to-V3 migration path;
- explicit policy for permissionless versus relayer-only queueing.
- a batch-level `PENDING/DISPUTED/FINALIZED/INVALIDATED` state shared by dispute and bridge logic;
- token-aware or token-independent challenge periods with no raw-decimal ambiguity.

## Test result

Command: `forge test -vv`

Initial review result: 65 passed, 0 failed, 0 skipped.

Post-hardening candidate result: 74 passed, 0 failed, 0 skipped. The candidate remains undeployed because authenticated trace commitments and canonical step execution are still open deployment gates.

The passing suites cover current contract behavior, DA activation boundaries, blobhash mismatch/missing/extra cases, state commitment continuity, direct batch invalidation effects, bond flows, faucet behavior, and fee-oracle behavior. They do not cover a production FPVM, canonical state witnesses, real multi-round adversarial bisection, L1 reorgs, diamond fork upgrades, or formal invariants.

## Required next test tracks

1. Stateful fuzz/invariant tests for deposits, queued withdrawals, finalization, invalidation, and liquidity conservation.
2. Multi-round bisection tests for 1, 2, 3, odd, even, and maximum trace lengths, including conflicting and missing midpoint proofs.
3. Forked diamond upgrade test with production storage snapshot and selector collision checks.
4. Cross-language golden vectors for transaction root, withdrawal root, leaf version, codec, compression, and DA hash.
5. Blob transaction/reorg/replacement lifecycle tests and independent beacon reconstruction.
6. Governance tests for multisig/timelock, delayed DA policy changes, pause boundaries, and ownership transfer.
7. Economic tests for concurrent disputes, stake reservations, reward solvency, and withdrawal liquidity.

## Production decision

- Controlled testnet bridge/batch operation: yes, with monitoring and explicit centralized trust assumptions.
- Permanent Blob DA on a protected testnet: conditional, after repeated beacon verification and lifecycle monitoring.
- Permissionless mainnet bridge: no.
- Mainnet fraud-proof security claim: no.
- Full EVM fault-proof VM claim: no.

The next engineering milestone should be a versioned, independently reproducible derivation specification and verifier. The FPVM/dispute redesign should consume that canonical derivation output instead of extending the current arithmetic transition helper model.
