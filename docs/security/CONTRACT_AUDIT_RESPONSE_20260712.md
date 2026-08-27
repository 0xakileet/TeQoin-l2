# TeQoin Contract Audit Response

Date: 2026-07-12

Scope reviewed: canonical sources under `sequencer/src/contracts`, the supplied aggressive audit, current Foundry tests, and the current Sepolia diamond owner.

## Executive decision

The report contains useful production-readiness warnings, but its severity count is not reliable. It mixes:

- real implementation defects;
- expected trust assumptions of an upgradeable testnet;
- known prototype limitations;
- findings against legacy or auxiliary contracts;
- and several technically incorrect claims.

The project must not claim full mainnet fault-proof security yet. The two largest remaining blockers are a real independently reproducible Cannon/MIPS execution path and migration of privileged ownership to a Safe plus timelock.

## Finding verdicts

| ID | Verdict | Correct severity | Response |
|---|---|---:|---|
| C-1 | Valid governance risk, not a standalone Solidity exploit | Production blocker | Diamond owner is currently an EOA. Added two-step ownership transfer, but a Safe and timelock remain mandatory operational work. |
| C-2 | Valid and already documented | Critical production blocker | `FaultProofVM` remains test-only. The Cannon adapter is fail-closed, but a pinned real MIPS verifier and independent execution pipeline are still required. |
| C-3 | Valid privileged-upgrade risk | High | Initial Cannon verifier can be configured once. Later replacement now requires a two-day on-chain delay with schedule, execute, and cancel operations. |
| C-4 | Partially valid; “arbitrary code execution” impact is overstated | Medium | Split challenge-period oracle and statistics recorder into distinct append-only storage fields and admin APIs. |
| C-5 | Valid sequencer trust-model risk | Critical production blocker | Replay protection works, but a compromised authorized deposit processor can invent deposits. Mainnet needs authenticated L1 deposit inclusion/derivation rather than trusting one key. |
| C-6 | Partially valid; owner already controls membership | Low/Medium | Sequencer removal now shifts entries and preserves relative order instead of swap-with-last reordering. |
| C-7 | Not a fraudulent-withdrawal vulnerability | Informational | Queueing requires a valid committed Merkle proof. Permissionless `queueWithdrawalV3` is intentional, and batch queueing is a relayer optimization. Added a regression test proving another registered sequencer cannot queue invalid data. |
| C-8 | Partially valid hardening concern, not token theft by itself | Medium | L2 token must now be contract code and report this bridge as its authorized bridge before pairing. |
| H-1 | Claimed APY drain sequence is incorrect | Governance/design | Depositing and withdrawing the owner’s own TEQ is not an exploit. `withdrawTEQ` does create reserve-governance risk. ETHStaking is not listed as active production infrastructure. |
| H-2 | Intended testnet behavior | Testnet abuse risk | Cooldown is recipient-based and funds go to the recipient, not the caller. Faucet must remain testnet-only; backend/IP/Sybil controls remain operational controls. |
| H-3 | Valid governance risk; numerical description is imprecise | Medium | Emergency scalar is privileged policy. Migrate owner to timelocked multisig before mainnet. |
| H-4 | Low-risk defense in depth | Low | Added `nonReentrant` to `slashBond`; existing checks-effects-interactions already prevented double slashing. |
| M-1 | Balance-delta recommendation is technically unsafe for arbitrary ETH recipients | Low | `.call` success is standard. Added `nonReentrant` to L2 `processDeposit` for defense in depth. |
| M-2 | Invalid | Informational | `LegacyDisputeNotAllowed` correctly tells callers that the legacy entry point cannot process an authenticated-trace batch. |
| M-3 | Invalid | None | Solidity supports equal contract names in separate source units through fully qualified names. The full Foundry build succeeds. Legacy source separation is still useful for clarity. |
| M-4 | Invalid and dangerous recommendation | None | Unused struct fields do not add per-call gas. Removing/reordering them would corrupt diamond storage. They must remain reserved. |
| M-5 | Valid | Medium | `DiamondInit` now writes all decoded configuration, initializes the guard, and is one-time only. |
| M-6 | Valid maintainability risk | Medium | Removed hardcoded `sload` slot numbers from fee calculation; Solidity variables now define storage access. |
| L-1 | Valid governance hardening | Production blocker | Diamond transfer is now two-step. Safe/timelock ownership remains required. |
| L-2 | Acceptable diamond design | Informational | A shared append-only reentrancy slot is appropriate for cross-facet protection. Storage-layout tests/review remain mandatory for every cut. |
| L-3 | Valid | Production blocker | The active L2 bridge source/bytecode provenance is still unproven in `contract-status.json`. Must be matched before mainnet. |
| L-4 | Valid hygiene issue | Low | Duplicate import removed. |
| L-5 | Mostly invalid threat model | Informational | An L1-stored legacy batch root is not rewritten by an L2 reorg. Legacy fallback should nevertheless be retired after all legacy withdrawals finalize. |
| L-6 | Same as M-4 | None | Field remains reserved to preserve storage layout. |

## Additional defect found during remediation

An authenticated dispute could reach the simplified `resolveDispute` function after narrowing because that function did not reject authenticated traces. It now reverts with `AuthenticatedTraceRequired`; authenticated disputes must use the Cannon resolver.

## Implemented changes

- Separate challenge oracle and challenge statistics recorder storage/APIs.
- Stable sequencer removal ordering.
- Two-step diamond ownership transfer.
- Functional one-time Diamond initializer.
- Timelocked Cannon verifier replacement.
- Simplified-resolver rejection for authenticated disputes.
- Reentrancy hardening for bond slashing and L2 deposit processing.
- Wrapped-token bridge binding before token-pair registration.
- Fee oracle storage access refactored away from hardcoded slots.
- Duplicate Diamond import removed.

## Verification

- Foundry: 94 passed, 0 failed.
- TypeScript sequencer build: passed.
- Rust workspace: 76 passed, 0 failed.
- Facet selector scan: 65 selectors, no collisions.
- Contract size checks: all production contracts below EIP-170 limit.
- `git diff --check`: passed.

New adversarial/regression coverage includes:

- authenticated disputes cannot use the simplified resolver;
- Cannon verifier replacement cannot bypass its delay;
- challenge oracle and recorder are independent;
- removing a sequencer preserves relative ordering;
- a registered sequencer cannot queue a fraudulent withdrawal proof;
- token pairs reject EOAs and wrapped tokens bound to another bridge;
- deposit replay remains blocked;
- Diamond initialization is complete and one-time;
- ownership does not change until the pending owner accepts.

## Remaining mainnet blockers

1. Transfer Diamond and all privileged production contracts to a reviewed Safe plus timelock.
2. Complete and independently reproduce the real MIPS/Cannon execution pipeline; never route production disputes to `FaultProofVM`.
3. Authenticate L1 deposits through canonical derivation/inclusion proofs instead of a single sequencer key.
4. Prove deployed L2 bridge bytecode against canonical source.
5. Deploy and externally audit the hardened facets/contracts; current edits are source candidates only.
6. Perform an independent third-party audit after the final deployment package and storage diff are frozen.
