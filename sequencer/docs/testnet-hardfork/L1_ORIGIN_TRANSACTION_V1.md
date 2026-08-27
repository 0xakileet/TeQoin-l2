# TeQoin L1-Origin Transaction V1

Status: consensus-frozen for the controlled testnet hard fork. The activation
height remains unset until the migration rehearsal, terminal commitments, and
rollback gates pass.

## Envelope

TeQoin reserves EIP-2718 type `0x7e` for deterministic transactions derived
from finalized L1 deposit and forced-inclusion events:

```text
0x7e || rlp([
  sourceHash,
  from,
  to,
  mint,
  value,
  gasLimit,
  isSystemTransaction,
  data
])
```

Canonical constraints:

- `sourceHash`, `from`, and `to` must be non-zero.
- `to` is always present; contract creation is not supported by V1.
- `gasLimit` must be non-zero.
- `data` is limited to 128 KiB.
- `isSystemTransaction` must be `false`.
- `mint`, `value`, and `gasLimit` use minimal canonical RLP integers.
- The envelope has no chain ID, nonce, fee fields, access list, or signature.
- `keccak256(canonicalEnvelope)` is the L2 transaction hash.

The encoding is shared by `LibL1OriginTransaction`, Rust
`L1OriginTransactionV1`, the execution client, and Codec V3 vectors. Any byte
change requires a new transaction version and coordinated hard fork.

## Activation And Admission

- Type `0x7e` is consensus-invalid before `teqoinL1OriginBlock`.
- Type `0x7e` is never accepted by the public transaction pool or
  `eth_sendRawTransaction`.
- Post-fork L1-origin transactions enter block construction only through the
  authenticated Engine API `payloadAttributes.transactions` list.
- The Engine API list accepts only type `0x7e`; it is not a general transaction
  bypass.
- Source hashes must be unique within a payload and globally unique in canonical
  L2 state. Canonical L1 derivation still maps one finalized source event to
  exactly one expected L2 position, but derivation is not the replay boundary.
- The engine-provided order is deposits first, forced calls second. User
  transactions may follow from the ordinary transaction pool.

## Global Replay Registry

The execution client consumes each accepted source hash in consensus state:

```text
registry = 0x42000000000000000000000000000000000000fe
REPLAY_DOMAIN = keccak256("TEQOIN_L1_ORIGIN_REPLAY_V1")
slot = keccak256(abi.encode(REPLAY_DOMAIN, sourceHash))
value = bytes32(uint256(1))
```

- A non-zero value at `slot` makes the block invalid with a replay error.
- The marker is written before inner EVM execution and remains written when the
  inner call fails, just as the authenticated transaction remains included.
- Genesis must reserve the registry account with nonce `1`, zero balance,
  empty code, and empty storage. A post-fork block is invalid if that nonce is
  missing or changed; execution never initializes the registry implicitly.
- The registry write is protocol state, charges no transaction gas, and is part
  of the post-state root replayed by every verifier.
- The registry address, domain, slot formula, and marker are consensus constants;
  changing any of them requires a coordinated hard fork.

## Execution Semantics

- The embedded `from` is authoritative; no ECDSA recovery is performed.
- Sender nonce is neither checked nor modified, including failure paths.
- The transaction is exempt from L2 execution fees and TeQoin L1 data fees.
- Its gas is metered and counts against the block gas limit.
- `mint` is credited to `from` before execution.
- The execution snapshot is taken after minting. An inner call revert, intrinsic
  gas failure, or value-transfer failure reverts post-mint changes, produces a
  failed typed receipt, and retains the mint.
- Insufficient remaining block gas is a block-invalidating error; the
  transaction cannot be silently skipped.
- Successful execution reports actual gas used and returns unused gas capacity
  to the block gas pool. No ETH gas refund or coinbase tip is paid because gas
  price is zero.
- Receipt encoding is the standard typed receipt:
  `0x7e || rlp([status, cumulativeGasUsed, logsBloom, logs])`.

The retained-mint failure rule matches deterministic deposit inclusion. It is
safe only because derivation authenticates finalized L1 escrow events and the
native deposit call is fixed and validated. Failed native deposit receipts must
trigger an operational alert because the minted value remains at the fixed
system depositor until an explicitly governed recovery procedure is executed.

## Deposit Derivation

- `from = 0xdeaddeaddeaddeaddeaddeaddeaddeaddead0001`.
- `to = canonical L2Bridge`.
- Native deposit: `mint = amount`, `value = amount`.
- ERC-20 deposit: `mint = 0`, `value = 0`.
- `gasLimit = 200,000` in V1.
- `data = processDeposit(...)` canonical calldata.

## Forced-Call Derivation

- `from = L1 enqueuer`.
- `to = queued target`.
- `mint = 0`, `value = 0`.
- `gasLimit` and `data` come from the authenticated L1 queue event and are
  bounded by protocol configuration.
- Forced calls execute in contiguous queue-index order.

## Required Test Gates

- Cross-language golden encoding and transaction hash equality.
- Strict malformed/non-canonical decode rejection.
- Pre-fork rejection and post-fork acceptance.
- Public txpool rejection.
- Engine API rejection of ordinary transactions, wrong ordering, duplicate
  source hashes, and `isSystemTransaction=true`.
- Success, EVM revert, intrinsic-gas failure, retained mint, unchanged nonce,
  zero fee, and block-gas exhaustion state-transition tests.
- Cross-block/global source-hash replay rejection and replay-slot golden vector.
- Standard typed receipt round trip and receipt-root vector.
- Deterministic deposit/forced derivation and Codec V3 artifact reconstruction.
