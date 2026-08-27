# Private Testnet-2 Staging Foundation Verification

Date: 2026-08-26

## Decision

The offline private testnet-2 foundation is implemented and passes the
available TypeScript, Solidity, Rust, and targeted TeQoin Geth verification
gates. The release flow now fails closed around chain identity, genesis,
checkpoint authority, deployment addresses, deployed runtime bytecode, role
separation, and manifest signatures.

This is an offline foundation verdict only. No staging contracts were
deployed, no staging chain was activated, and no live testnet-1 state was
modified by this verification cycle.

## Frozen Inputs

| Item | Frozen value |
| --- | --- |
| Staging L2 chain and network ID | `420378` |
| L1 settlement chain ID | `11155111` (Sepolia) |
| First rule-active L2 block | `1` |
| Immutable activation parent | block `0` |
| `COMMITMENTS.md` SHA-256 | `1d7c8ec531e5aa57f2db0604d4307704bf62821a0a1eb139e1eb7a3dd91ad1b5` |
| `L1_ORIGIN_LIMITS_CHANGE_REVIEW.md` SHA-256 | `24a743e74e1f18d013d652ab2c782c47b52a26698b2360631472c625fdec46e4` |
| Helios source revision | `204c998a927348e1c000a664f08d5b37b1b0d924` |
| Helios binary SHA-256 | `309a5f9c16bdfb871ecd6bf2469e02aa1c64a22afdbb5f8889af1628c7a9593b` |

The synthetic two-datadir Geth validation produced identical block-zero
results:

| Field | Synthetic fixture value |
| --- | --- |
| Block hash | `0xe66c1794870e79ab074aeddf74305d92bb1463f719fb9ad289c567f308946dbf` |
| State root | `0xace18463fc7c7de0fabde237d7af5ac45a4bb73b833b89c5c14b284793f3f4` |

These two values belong only to the synthetic fixture. They are not approved
as the final private testnet-2 genesis.

## Release Controls Implemented

- Encrypted JSON keystores and owner-only password files replace raw private
  keys in genesis checkpoint and deployment-manifest signing paths.
- Signing secret files must be absolute, regular, single-link, owner-only,
  owned by the running user, outside the repository, non-empty, and bounded in
  size.
- The checkpoint signer and deployment-manifest signer are pinned to the
  frozen staging authorities instead of trusting self-declared signer fields.
- The unsigned manifest is assembled deterministically from the signed
  checkpoint, exact genesis document, L1 phase-A deployment record, and L2
  bootstrap record.
- CREATE addresses are recomputed from the frozen deployers and nonces instead
  of trusting deployment JSON addresses.
- L1 and L2 constructor topology is cross-checked before a manifest can be
  signed.
- Every declared contract is bound to the SHA-256 release artifacts and the
  Keccak-256 hash of its deployed runtime bytecode.
- The online verifier checks both chain IDs, block-zero hash and state root,
  replay-registry allocation, governance-role code policy, contract presence,
  EIP-7702 exclusion, and signed runtime bytecode hashes.
- The manifest rejects the legacy testnet chain ID, retired testnet-1 owner,
  duplicated roles, same-chain contract address reuse, missing contracts,
  path traversal, specification drift, and signature tampering.

## Verification Results

| Gate | Command | Result |
| --- | --- | --- |
| TypeScript build | `npm run build -- --pretty false` | Pass |
| Genesis/checkpoint/manifest security | `npm run test:genesis-active-foundation` | Pass: 48 scenarios |
| Complete staging foundation | `npm run test:staging-foundation` | Pass: 48 + 11 scenarios and 4 Solidity tests |
| Candidate contract build | `cd mainnet-contracts && forge build` | Pass |
| Candidate contract suite | `cd mainnet-contracts && forge test` | Pass: 315 tests, 0 failed, 0 skipped |
| Sequencer Solidity suite | `forge test` | Pass: 94 tests, 0 failed, 0 skipped |
| Rust workspace | `cargo test --workspace --locked` | Pass: 149 tests |
| Rust formatting | `cargo fmt --all -- --check` | Pass |
| Rust lint | `cargo clippy --workspace --all-targets --locked -- -D warnings` | Pass |
| Targeted TeQoin Geth gates | package-specific `go test` runs | Pass |
| Targeted TeQoin Geth formatting | `gofmt` gate | Pass |
| Targeted TeQoin Geth static analysis | package-specific `go vet` | Pass |
| Repository diff whitespace | `git diff --check` | Pass |
| New staging-file secret scan | `gitleaks detect --no-git --redact` | Pass: 0 findings |

The candidate Solidity total includes fuzzing and stateful invariants for
bridge solvency, token-supply conservation, deposit replay protection,
withdrawal/message nonce accounting, exact batch continuity, invalid-batch
finality blocking, and overdue forced-transaction inclusion.

The targeted Geth gates cover TeQoin chain parameters, L1-origin transaction
encoding and validation, raw database records, transaction-pool rejection,
Engine/Catalyst envelope handling, authenticated parent beacon roots,
deterministic miner payload construction, fee logic, and rollout genesis.

## Known Test Limitations

- The full upstream Geth suite is not recorded as passing. One unrelated
  upstream long-chain test timed out, and one rawdb test attempted to write to
  the read-only source mount. Targeted TeQoin consensus gates passed.
- Raw `cargo test` for the N-API crate emits unresolved Node-API symbol warnings
  because it is not loaded by Node in that test mode; all six Rust-side FFI
  tests pass.
- Foundry reports non-blocking lint guidance and cannot write its signature
  cache under `/root/.foundry` in the restricted verification environment.
- No fork or live-network deployment test is represented by this report.

## Deployment Blockers

1. Fund the fresh staging deployer on Sepolia. Its observed balance is zero.
2. Deploy and verify distinct owner and guardian Safe contracts.
3. Pin and deploy the real Cannon dispute factory/coordinator topology.
4. Produce the final L2 bootstrap export and final genesis document.
5. Approve a current Helios checkpoint and rehearse stale-checkpoint failure.
6. Generate and independently verify the final signed genesis checkpoint.
7. Freeze clean source revisions and reproducible container image digests. The
   current candidate Geth image is local and was built from a dirty source
   tree, so it is not a release artifact.
8. Deploy phase A, assemble the unsigned manifest, independently review it,
   sign it with the external encrypted manifest authority, and run the online
   verifier against both chains.
9. Exercise server firewall, backup, restore, log rotation, disk alerts, signer
   monitoring, and rollback gates.
10. Run controlled Blob DA from batch one and prove independent L1-plus-beacon
    reconstruction before permanent activation.

## Release Verdict

The code foundation is ready for private staging deployment preparation. It is
not yet approved for staging activation, public testnet migration, or mainnet.
Passing the online manifest verifier after a real deployment is a mandatory
release gate, not an optional post-deployment check.
