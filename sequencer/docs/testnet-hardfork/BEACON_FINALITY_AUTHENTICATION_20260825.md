# Beacon Finality Authentication - 2026-08-25

## Current finding

The local Sepolia Lighthouse exposes all required light-client data endpoints:

- genesis data and `genesis_validators_root`;
- light-client bootstrap for a trusted finalized Beacon root;
- sync-committee period updates;
- finality and optimistic updates;
- Capella-and-later execution payload headers and execution branches.

The current producer still asks an execution JSON-RPC endpoint for the
`finalized` label. Header continuity and SystemConfig storage proofs are then
verified, but the starting finality assertion is trusted. That is not adequate
for activation.

## Required trust model

The finality verifier must start from an operator-approved, out-of-band Sepolia
Beacon checkpoint within the weak-subjectivity period. It must then:

1. verify the bootstrap header root and current sync-committee Merkle branch;
2. process every required sync-committee period update;
3. verify aggregate BLS signatures with the correct fork-domain and Sepolia
   genesis validators root;
4. verify the finality branch;
5. verify the execution-payload-header branch against the finalized Beacon
   header body root;
6. emit the authenticated execution block hash, number, state root, Beacon
   block root, and slot;
7. persist the light-client store and latest trusted checkpoint atomically;
8. fail closed on stale checkpoints, missing periods, weak participation,
   endpoint disagreement, optimistic execution, or execution-header mismatch.

Only that authenticated execution state root may anchor SystemConfig storage
proofs and L1 receipt/header derivation.

## Implementation boundary

Do not implement BLS/SSZ consensus verification ad hoc in TypeScript. Use a
pinned, reviewed Ethereum light-client implementation and expose a loopback-only
authenticated boundary to the sequencer. The sequencer must have no fallback to
an ordinary provider's `finalized` label.

The preferred candidate is a source-pinned Helios build configured for Sepolia,
the local Lighthouse light-client API, a manually approved weak-subjectivity
checkpoint, strict checkpoint age, loopback binding, and a dedicated data
directory. The downloaded release binary was **not executed** because its
provenance had not yet been approved or independently built from reviewed
source.

The reviewed candidate is Helios `0.11.1`, Git commit
`204c998a927348e1c000a664f08d5b37b1b0d924`. Its pinned Sepolia configuration
contains the correct Sepolia genesis validators root and an explicit Fulu fork
at epoch `272640`. Deployment still requires source review/build approval; this
record does not approve a precompiled binary.

## Live data-path check

On 2026-08-25 the local Lighthouse reported:

- fully synced, non-optimistic, and execution layer online;
- Fulu light-client finality update at Beacon slot `10993504`;
- finalized Sepolia execution block `11563618`;
- execution and finality Merkle branches present.

The finalized execution block hash and state root from that light-client update
matched local Sepolia Geth exactly. This proves endpoint/data compatibility; it
does not replace BLS/SSZ verification in the Helios boundary.

## Activation gate

Beacon finality remains blocked until all of these pass:

- verifier source/version and build provenance are pinned;
- the initial trusted checkpoint is approved independently;
- positive sync reaches the local Lighthouse finalized slot;
- corrupted signature, branch, execution header, network identity, and stale
  checkpoint tests fail closed;
- the authenticated execution block matches local Sepolia Geth by hash;
- the producer consumes only the verified boundary;
- restart recovery resumes from the persisted store without trusting a new RPC
  label.
