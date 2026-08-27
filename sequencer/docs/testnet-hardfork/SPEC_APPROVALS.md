# Consensus Specification Approval Ledger

This ledger records reviewed document identities. Approval applies only to the
exact bytes represented by each SHA-256 value.

| Date | Document | SHA-256 | Status |
| --- | --- | --- | --- |
| 2026-08-25 | `mainnet-contracts/spec/COMMITMENTS.md` | `1d7c8ec531e5aa57f2db0604d4307704bf62821a0a1eb139e1eb7a3dd91ad1b5` | Approved |
| 2026-08-25 | `mainnet-contracts/spec/L1_ORIGIN_LIMITS_CHANGE_REVIEW.md` | `24a743e74e1f18d013d652ab2c782c47b52a26698b2360631472c625fdec46e4` | Approved |

Any edit invalidates the corresponding approval and requires a new hash and a
new review entry. This ledger records the approval received for Phase 1; it is
not a substitute for cryptographic release signatures or a governance vote.
