# Staging Deployment Manifest

The private testnet-2 release is identified by one signed
`teqoin.stagingDeploymentManifest.v1` document. It contains public identities
and hashes only; private keys, RPC credentials, JWT values, and environment
files are forbidden.

The canonical TypeScript definition and fail-closed validator are in
`src/services/staging-deployment-manifest.ts`.

## Required bindings

The manifest binds:

- the unique L2 chain/network ID and Sepolia L1 chain ID;
- genesis-active marker `0` and first rule-active block `1`;
- genesis block hash, state root, and exact genesis-file SHA-256;
- the reserved replay-registry allocation;
- approved consensus-specification hashes;
- signed genesis checkpoint hash and signer;
- full Git revisions and build-artifact hashes for sequencer, Rust core, Geth,
  contracts, and Helios;
- deployed contract addresses and separated public role addresses;
- every required release artifact by safe relative path and SHA-256;
- release identity, creation time, signer, manifest hash, and signature.

The validator rejects testnet-1 chain ID `420377`, the retired testnet-1
administrator address, duplicate role addresses, incomplete components, path
traversal, noncanonical revisions/hashes, changed approved spec hashes, and any
genesis mode other than block `1` as the first post-rule block.

The contract inventory is fail-closed: all initial L1 facets, DiamondInit,
SystemConfig, timelock, upgrade registry, fee vault, both escrows, token-pair
registry, Diamond, Cannon factory, dispute coordinator, and all four L2 system
contracts are required. Missing entries and same-chain address reuse are
rejected. The deployer, proposer, Blob submitter, queue relayer, finalizer, fee
updater, and watcher must match the frozen staging network identity.

Before publication, `assertStagingCheckpointBinding` verifies that the signed
manifest and signed checkpoint name the same chain, genesis block/state/file,
signer, and replay-registry allocation. `assertStagingRoleCodePolicy` then reads
every role on L1: owner and guardian Safes must be deployed contracts; signing
roles must be plain EOAs; EIP-7702 delegated accounts are forbidden in either
set. `assertStagingReleaseSignerPolicy` independently pins the checkpoint and
manifest authorities so a self-declared signer cannot authorize a release.

## Publication procedure

1. Produce the final genesis and verify block zero independently.
2. Generate and approve the genesis-active checkpoint.
3. Freeze all component revisions and artifact hashes in a reviewed component
   identity JSON file.
4. Deploy candidate contracts and record their complete public address set.
5. Set the final genesis, checkpoint, phase-A L1, L2 bootstrap, and component
   identity paths, then run `npm run staging:assemble-manifest`. The assembler
   independently checks deterministic CREATE addresses, both chain IDs, nonce
   ranges, genesis binding, checkpoint authority, and cross-chain constructor
   wiring before emitting an unsigned manifest.
6. Move the unsigned manifest to an offline release host. Configure
   `STAGING_DEPLOYMENT_MANIFEST_UNSIGNED_PATH`,
   `STAGING_DEPLOYMENT_MANIFEST_OUTPUT_PATH`,
   `STAGING_MANIFEST_SIGNER_KEYSTORE_FILE`, and
   `STAGING_MANIFEST_SIGNER_KEYSTORE_PASSWORD_FILE`, then run
   `npm run staging:sign-manifest`. Raw signing keys are rejected.
7. Verify the signature and every referenced file on a second machine.
8. Publish the manifest, checkpoint, genesis, contract deployment records, and
   checksums together before starting block production.

Manifest assembly requires:

```text
STAGING_RELEASE_ID=<safe-release-id>
STAGING_RELEASE_CREATED_AT=<ISO-8601-time>
STAGING_GENESIS_FILE=/absolute/path/to/genesis.json
TESTNET_HARDFORK_CHECKPOINT_PATH=/absolute/path/to/checkpoint.json
STAGING_L1_PHASE_A_MANIFEST_PATH=/absolute/path/to/l1-phase-a.json
STAGING_L2_BOOTSTRAP_MANIFEST_PATH=/absolute/path/to/l2-bootstrap.json
STAGING_COMPONENT_IDENTITIES_PATH=/absolute/path/to/component-identities.json
```

Checkpoint generation and validation are documented in
`docs/staging/GENESIS_ACTIVE_CHECKPOINT.md`.

For release verification, pin `STAGING_DEPLOYMENT_MANIFEST_HASH`, set the
manifest/checkpoint paths, an independently operated Sepolia `L1_RPC_URL`, and
an independently initialized staging `L2_RPC_URL`, then run
`npm run staging:verify-manifest`. The command verifies both signatures, their
cross-document bindings, L1 chain identity, deployed Safe code, plain signing
EOAs, every declared L1/L2 contract, frozen release authorities, L2 block-zero
hash/state root, the replay-registry allocation, and the absence of EIP-7702
role delegation.

Changing any field creates a new release manifest. A mutable "latest" file may
point to a release ID, but it is never itself the source of truth.
