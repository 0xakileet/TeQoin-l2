# Genesis-Active Checkpoint

Private testnet-2 uses checkpoint schema
`teqoin.testnetHardforkCheckpoint.v5`. Activation marker `0` means the immutable
genesis block is the activation parent; block `1` is the first rule-active
execution block and the first candidate batch starts there. The schema contains
no legacy epoch.

## Bound data

The signed checkpoint binds:

- exact genesis file SHA-256 plus canonical config and alloc hashes;
- block-zero hash, parent, state root, timestamp, gas parameters, and extra data;
- the replay registry at `0x42000000000000000000000000000000000000fe`
  with nonce `1`, zero balance, empty code, and empty storage;
- L2 message-passer code and storage roots proven at block zero;
- Sepolia settlement/SystemConfig identity and authenticated config snapshot;
- Helios-authenticated L1 scan boundary and parent hash;
- Header V5, Codec V3, zstd compression V1, and Blob DA from batch one.

## Generation

Use the frozen stage-only checkpoint signer through an encrypted JSON keystore.
Both the keystore and one-line password file must be absolute, owner-only files
outside every Git worktree. Raw private-key environment variables are rejected
for genesis-active releases. Configure the normal candidate addresses plus:

```text
TESTNET_HARDFORK_CHECKPOINT_MODE=genesis-active
TESTNET_GENESIS_FILE=/absolute/path/to/genesis.json
TESTNET_HARDFORK_EPOCH_ID=<release-epoch>
TESTNET_GENESIS_EPOCH_LABEL=<safe-label>
L1_HELIOS_RPC_URL=http://127.0.0.1:18545
L1_FINALITY_MAX_AGE_SECONDS=1800
CHECKPOINT_SIGNER_KEYSTORE_FILE=/root/teqoin-secrets/staging/checkpoint-signer.json
CHECKPOINT_SIGNER_KEYSTORE_PASSWORD_FILE=/root/teqoin-secrets/staging/checkpoint-signer.password
```

Then run `npm run hardfork:checkpoint`. The generator fails closed unless:

- L2 RPC block zero and the genesis document use the same chain ID;
- the replay-registry allocation is exact;
- the message passer exists and its EIP-1186 proof matches its code hash;
- the L1 settlement exists at the scan boundary;
- Helios authenticates a finalized L1 block covering that boundary;
- SystemConfig origin limits satisfy the joint gas bounds.
- chain `420378` is signed by the frozen checkpoint authority.
- signer files are regular, non-linked, owner-only files outside the worktree.

The generated file is not sufficient by itself. Verify it on a second machine,
pin its manifest hash in the sequencer configuration, and cross-bind it to the
signed staging deployment manifest using `assertStagingCheckpointBinding`.

## Legacy compatibility

Schema V4 remains readable solely for the existing testnet-1 transition and
requires activation exactly at terminal block plus one. A V4 checkpoint cannot
be used for the genesis-active staging release; V5 rejects legacy epoch fields
and inherited deposit cursors.
