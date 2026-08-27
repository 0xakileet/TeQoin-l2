# Fraud-Proof Foundation

Status: not production EVM fault proof.

These contracts currently provide a development foundation for bonds, dispute lifecycle, challenge-period integration, and batch invalidation. They do not provide a canonical Ethereum state witness model or arbitrary EVM single-step verification.

Key blockers:

- `DisputeGame.sol` does not maintain a complete, sound bisection boundary-state model.
- `FaultProofVM.sol` hashes supplied arrays with `keccak256(abi.encode(...))`; this is not an Ethereum state trie root.
- ERC-20 checks do not authenticate canonical storage keys or state proofs.
- Generic EVM storage writes are intentionally rejected.
- The current watchtower confirmation model is permissioned attestation, not cryptographic validity proof.

`SequencerFacetV3.sol` is a legacy prototype. The active maintained facet is `../diamond/facets/SequencerFacet.sol`.

Do not deploy these files as a mainnet fault-proof system until the production-readiness blockers in `/data/TeQoin/docs/security/CONTRACT_PRODUCTION_READINESS_REVIEW_20260711.md` are closed and externally audited.
