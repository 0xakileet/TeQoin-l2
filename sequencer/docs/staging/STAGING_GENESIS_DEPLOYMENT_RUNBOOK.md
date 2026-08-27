# Private Testnet-2 Genesis And Deployment

This runbook is the release order for TeQoin private testnet-2. It is a clean,
genesis-active staging chain, not an upgrade of testnet-1. No step may be
skipped, reordered, or performed against the live testnet-1 addresses.

## Frozen identity

- L1: Sepolia, chain ID `11155111`
- L2 chain/network ID: `420378`
- Header: V5
- batch codec: V3
- compression: zstd V1
- required DA: Ethereum Blob from batch `1`
- block gas limit: `30,000,000`
- block time: `5` seconds
- first rule-active L2 block: `1`

The public role set is in `docs/staging/STAGING_KEY_ADDRESSES_20260825.json`.
The deterministic CREATE plan is in
`docs/staging/STAGING_DETERMINISTIC_ADDRESS_PLAN_20260826.json`. Neither file
contains a secret.

## Release order

1. Deploy independent three-signer owner and guardian Safes on Sepolia.
2. Pin a real Cannon dispute-game factory and game type for staging.
3. Predeploy `TeQoinDisputeCoordinator` so its immutable settlement address is
   the predicted staging Diamond.
4. Recheck the staging deployer's Sepolia `latest` and `pending` nonces are both
   zero. Abort on any pending transaction or address drift.
5. Start an isolated local bootstrap L2 with chain ID `420378`, RPC bound to
   loopback, and no peers.
6. Run `npm run staging:deploy-l2-bootstrap` with the encrypted staging deployer
   keystore. The script deploys exactly four contracts at nonces `0..3` and
   refuses raw private-key environment variables, non-loopback RPC, nonce drift,
   or constructor-wiring drift.
7. Stop block production and export the full bootstrap allocation, including
   code, storage, balances, and nonces.
8. Run `npm run staging:assemble-genesis`. Independently review the resulting
   genesis SHA-256, replay-registry allocation, system-contract runtime code,
   deployer nonce `4`, chain configuration, and block-zero header.
9. Initialize two clean TeQoin Geth datadirs from the exact genesis file. Both
   nodes must produce the same block-zero hash and state root. Do not proceed on
   a parser warning, root mismatch, or unexpected chain configuration.
10. Run the L1 phase-A script from `mainnet-contracts` with Forge's named
    encrypted-keystore account. It requires the exact genesis roots, genesis-file
    SHA-256, external governance contracts, and fresh deployer nonce zero.
11. Verify all 16 CREATE addresses, selector count, facet routing, SystemConfig
    V4 snapshot, immutable wiring, genesis batch zero, and Blob policy.
12. Through the owner Safe, call `SystemConfig.transferOwnership(timelock)`.
13. Through the owner Safe, schedule `SystemConfig.acceptOwnership()` in the
    TeQoin timelock. After the live delay, execute it permissionlessly.
14. Run `VerifyStagingL1.s.sol`. A release fails until `SystemConfig.owner()` is
    the timelock and `pendingOwner()` is zero.
15. Start the final L2 nodes without public RPC and produce no user blocks yet.
16. Start source-built Helios from the pinned trusted checkpoint, then generate
    the signed genesis-active checkpoint with `npm run hardfork:checkpoint`
    using the encrypted checkpoint-signer keystore and password file.
17. Assemble the final unsigned deployment manifest with
    `npm run staging:assemble-manifest`. It must list every required L1/L2
    contract, frozen component revisions, artifact hashes, roles, genesis, and
    checkpoint. Sign it outside the build host with
    `npm run staging:sign-manifest` and the encrypted manifest-signer keystore.
18. Verify the manifest and checkpoint on a second machine with
    `npm run staging:verify-manifest`, an independently operated Sepolia RPC,
    and a clean staging node initialized from the signed genesis.
19. Publish the signed genesis, checkpoint, deployment manifest, checksums, and
    legacy-epoch notice before allowing block `1`.
20. Start one controlled Blob batch, reconstruct it from L1 and Beacon data,
    then open the private network to the team only after all monitors are green.

## Required secret handling

- Use absolute paths to encrypted keystores and password files outside every Git
  worktree.
- Secret files must be regular, non-symlink, deployment-user-owned files with no
  group or other permission bits (`0600` or stricter), and must not have hard
  links.
- Do not use raw private-key, mnemonic, JWT, RPC-key, or Safe-signature values in
  environment files, command history, deployment JSON, or release archives.
- Keep deployer, proposer, Blob submitter, queue relayer, finalizer, fee updater,
  watcher, checkpoint signer, manifest signer, owner Safe, and guardian Safe
  identities separate.

## Current status

As of 2026-08-26, the chain identity and operational EOAs are frozen; the
Sepolia staging deployer has nonce `0`, no pending transactions, and zero ETH.
The genesis assembler, L2 bootstrap script, L1 phase-A script, delayed ownership
handover, manifest validator, and checkpoint schemas are implemented and tested
offline. No staging contract has been deployed and no final genesis/checkpoint
has been signed yet.
