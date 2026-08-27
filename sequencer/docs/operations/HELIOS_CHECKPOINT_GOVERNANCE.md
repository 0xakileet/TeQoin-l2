# Helios Checkpoint Governance

## Purpose

Helios replaces trust in an execution RPC's `finalized` label with an Ethereum
light-client proof rooted in a weak-subjectivity checkpoint. This improves the
trust boundary, but the bootstrap checkpoint remains an out-of-band trust input
and is governed as release material.

The approved source build is pinned in
`ops/build-manifests/helios-0.11.1-linux-x86_64-20260825.json`. The service must
not start until a checkpoint manifest has been reviewed and signed.

## Checkpoint source

A candidate checkpoint must be the Beacon block root at the first slot of a
finalized Sepolia epoch. The release operator records:

- network, chain ID, and genesis validators root;
- epoch, slot, Beacon block root, and observed finalization time;
- corresponding execution block number, hash, state root, and timestamp;
- the local Lighthouse response and at least two independent observations;
- checkpoint age, expiry, manifest SHA-256, and approver signatures.

The local Lighthouse node is one observation, not the sole authority. Endpoint
responses are retained with the manifest. A majority match is necessary but is
not a substitute for human review of network and genesis identity.

## Approval

For private testnet-2, two of three named Security/Release operators approve the
manifest with detached signatures. The operator installing the checkpoint must
not be the only approver. Mainnet must replace this staging policy with the
ratified TeQoinSafe/timelock release process before launch.

The approved checkpoint is written to
`/etc/teqoin/helios-sepolia.env`, owned by `root:teqoin-helios`, mode `0640`.
The file contains no private key. Changes require a new manifest, signatures,
change record, and service health verification.

## Rotation

While running, Helios verifies sync-committee updates and tracks newer finalized
checkpoints. The explicitly configured bootstrap checkpoint is nevertheless
rotated at least every seven days and before planned recovery or migration. This
ensures a restart never depends on a stale bootstrap even if the local cache is
lost.

Rotation procedure:

1. Generate a new candidate manifest from finalized Beacon data.
2. Obtain two independent approvals.
3. Verify its network, genesis root, epoch boundary, and age.
4. Replace the environment file atomically and retain the previous manifest.
5. Restart only Helios and confirm sync, finalized height, and execution-header
   equality against the local L1 node.
6. Confirm the sequencer's Helios boundary accepts the same finalized header.

No automatic checkpoint website, fallback URL, or ordinary execution RPC label
may replace this approval path.

## Stale or unavailable checkpoint

The service runs with `--strict-checkpoint-age`; Helios rejects a bootstrap older
than 14 days. Operations alert at seven days, escalate at ten days, and halt at
14 days. If the checkpoint, Lighthouse endpoint, Helios RPC, or proof becomes
unavailable or inconsistent:

- L1-origin derivation and new batch production fail closed;
- no fallback to `eth_getBlockByNumber("finalized")` is permitted;
- read-only L2 and explorer services may remain available;
- an approved fresh checkpoint or repaired verified endpoint is required before
  production resumes;
- the mismatch and recovery evidence are retained as an incident artifact.

## Runtime boundary

Helios binds only to `127.0.0.1:18545`. Its execution and consensus sources are
loopback endpoints. The sequencer uses
`L1_FINALITY_MODE=helios` and
`L1_HELIOS_RPC_URL=http://127.0.0.1:18545`. The service template deliberately
omits `--fallback` and `--load-external-fallback`.
