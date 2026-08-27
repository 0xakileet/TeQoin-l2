//! Independent TeQoin mainnet derivation from Ethereum L1 evidence.
//!
//! This crate deliberately has no database or sequencer-RPC dependency. It
//! accepts execution headers and complete bodies already verified by
//! `teqoin-l1-proof`, authenticates the EIP-4844 batch transaction and blob
//! sidecars, decodes the bounded V3 artifact, and derives every deposit and
//! forced call from L1 receipt logs.

use std::collections::{HashMap, HashSet};

use alloy_primitives::{Address, B256, U256};
use c_kzg::{ethereum_kzg_settings, Blob, Bytes48};
use sha2::{Digest, Sha256};
use teqoin_batch_codec::{
    artifact_commitments_v3, decode_fault_proof_batch_v3, CanonicalTransactionV3, DepositRecordV1,
    FaultProofBatchV3, ForcedCallRecordV1, L1SourcePositionV1, TransactionKindV3,
    FP_CODEC_VERSION_V3, MAX_FP_BATCH_SIZE_V3, MAX_FP_DEPOSITS_V3, MAX_FP_FORCED_CALLS_V3,
};
use teqoin_commitments::{
    blob_set_commitment_v1, decode_submit_batch_blob_calldata_v5, system_depositor_v1,
    BatchHeaderV5, CommitmentError, DepositMessageV1, DepositSourceV1, ForcedCallV2,
    ForcedSourceV1, L1OriginTransactionV1, DEPOSIT_GAS_LIMIT_V1,
};
use teqoin_compression::decompress_zstd_bounded;
use teqoin_l1_proof::{
    decode_blob_transaction, L1ProofError, VerifiedBlockBody, VerifiedHeaderChain,
    VerifiedTransactionReceipt,
};
use teqoin_merkle::keccak256;
use thiserror::Error;

pub const COMPRESSION_VERSION_ZSTD_V1: u64 = 1;
pub const DA_MODE_BLOB: u64 = 2;
pub const BLOB_BYTES: usize = 131_072;
pub const FIELD_ELEMENTS_PER_BLOB: usize = 4_096;
pub const PAYLOAD_BYTES_PER_FIELD_ELEMENT: usize = 31;
pub const PAYLOAD_BYTES_PER_BLOB: usize = FIELD_ELEMENTS_PER_BLOB * PAYLOAD_BYTES_PER_FIELD_ELEMENT;
pub const DEPOSIT_FORMAT_VERSION_V1: u16 = 1;
pub const FORCED_FORMAT_VERSION_V2: u16 = 2;
pub const MAX_L1_ORIGIN_EVENTS_V1: usize = MAX_FP_DEPOSITS_V3 + MAX_FP_FORCED_CALLS_V3;

#[derive(Debug, Error)]
pub enum DerivationError {
    #[error("L1 proof error: {0}")]
    L1Proof(#[from] L1ProofError),
    #[error("commitment error: {0}")]
    Commitment(#[from] CommitmentError),
    #[error("invalid L1 evidence set: {0}")]
    InvalidEvidence(&'static str),
    #[error("batch transaction not found in verified L1 bodies")]
    BatchTransactionNotFound,
    #[error("invalid batch transaction: {0}")]
    InvalidBatchTransaction(&'static str),
    #[error("invalid blob sidecar: {0}")]
    InvalidBlob(&'static str),
    #[error("KZG proof verification failed at blob {0}")]
    KzgProofFailed(usize),
    #[error("KZG verifier failed at blob {index}: {reason}")]
    KzgVerifierFailed { index: usize, reason: String },
    #[error("invalid DA artifact: {0}")]
    InvalidArtifact(&'static str),
    #[error("batch codec error: {0}")]
    Codec(String),
    #[error("invalid TeQoin L1 event: {0}")]
    InvalidEvent(&'static str),
    #[error("L1 event set does not match the batch artifact: {0}")]
    EventMismatch(&'static str),
    #[error("batch header does not match independently derived artifact: {0}")]
    HeaderMismatch(&'static str),
}

pub trait BlobKzgVerifier {
    fn verify_blob_kzg_proof(
        &self,
        blob: &[u8; BLOB_BYTES],
        commitment: &[u8; 48],
        proof: &[u8; 48],
    ) -> Result<bool, String>;
}

/// Production host-side verifier backed by Ethereum's audited c-kzg library.
///
/// The embedded Ethereum trusted setup is supplied by the pinned `c-kzg`
/// dependency. Precomputation level zero keeps construction deterministic and
/// avoids process-specific configuration affecting verification results.
#[derive(Debug, Default, Clone, Copy)]
pub struct EthereumCkzgVerifier;

impl BlobKzgVerifier for EthereumCkzgVerifier {
    fn verify_blob_kzg_proof(
        &self,
        blob: &[u8; BLOB_BYTES],
        commitment: &[u8; 48],
        proof: &[u8; 48],
    ) -> Result<bool, String> {
        let blob = Blob::from_bytes(blob).map_err(|error| error.to_string())?;
        let commitment = Bytes48::from_bytes(commitment).map_err(|error| error.to_string())?;
        let proof = Bytes48::from_bytes(proof).map_err(|error| error.to_string())?;
        ethereum_kzg_settings(0)
            .verify_blob_kzg_proof(&blob, &commitment, &proof)
            .map_err(|error| error.to_string())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobSidecarV1 {
    pub blob: Box<[u8; BLOB_BYTES]>,
    pub commitment: [u8; 48],
    pub proof: [u8; 48],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DerivationContextV1 {
    pub l1_chain_id: u64,
    pub l2_chain_id: u64,
    pub settlement_contract: Address,
    pub l2_bridge: Address,
    pub previous_batch_hash: B256,
    pub previous_deposit_source: Option<L1SourcePositionV1>,
    pub event_scan_start: u64,
    /// Consensus-frozen origin lane bounds for this hard-fork epoch.
    pub origin_max_transactions_per_block: u32,
    pub origin_max_gas_per_block: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedDerivedBatchV1 {
    pub header: BatchHeaderV5,
    pub batch: FaultProofBatchV3,
    pub batch_transaction_hash: B256,
    pub compressed_payload: Vec<u8>,
    pub uncompressed_artifact: Vec<u8>,
    /// Last deposit source actually included in this artifact. This is distinct
    /// from the producer's L1 scan cursor: a bounded L2 block may consume only
    /// a canonical prefix of a larger finalized deposit backlog.
    pub last_included_deposit_source: Option<L1SourcePositionV1>,
}

/// Canonical finalized L1 block identity supplied to the deterministic origin
/// transaction builder. A contiguous sequence is required so a caller cannot
/// silently omit a block between its persisted cursor and selected L1 origin.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CanonicalL1BlockV1 {
    pub number: u64,
    pub hash: B256,
}

/// One authenticated receipt log in Ethereum block-global log order.
///
/// `source.log_index` is the block-global JSON-RPC `logIndex`, not the index
/// within one transaction receipt. This distinction is consensus-critical for
/// deposit and forced-call source hashes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CanonicalL1EventV1 {
    pub source: L1SourcePositionV1,
    pub address: Address,
    pub topics: Vec<B256>,
    pub data: Vec<u8>,
    pub receipt_success: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct L1OriginDerivationContextV1 {
    pub l1_chain_id: u64,
    pub l2_chain_id: u64,
    pub settlement_contract: Address,
    pub l2_bridge: Address,
    pub canonical_blocks: Vec<CanonicalL1BlockV1>,
    pub previous_deposit_source: Option<L1SourcePositionV1>,
    pub forced_queue_start: u64,
}

/// Deterministic L1-origin prefix for one or more L2 blocks. Transactions are
/// always deposits first (canonical L1 order), then forced calls (FIFO queue
/// order). User transactions are appended only after this list by the engine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DerivedL1OriginTransactionsV1 {
    pub l1_origin_number: u64,
    pub l1_origin_hash: B256,
    pub transactions: Vec<CanonicalTransactionV3>,
    pub transaction_hashes: Vec<B256>,
    pub deposits: Vec<DepositRecordV1>,
    pub forced_calls: Vec<ForcedCallRecordV1>,
    pub last_deposit_source: Option<L1SourcePositionV1>,
    pub forced_queue_start: u64,
    pub forced_queue_end: u64,
    pub total_gas_limit: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedL1DataV1 {
    chain: VerifiedHeaderChain,
    bodies: Vec<VerifiedBlockBody>,
}

impl VerifiedL1DataV1 {
    pub fn new(
        chain: VerifiedHeaderChain,
        bodies: Vec<VerifiedBlockBody>,
    ) -> Result<Self, DerivationError> {
        if chain.headers().len() != bodies.len() {
            return Err(DerivationError::InvalidEvidence(
                "header/body count mismatch",
            ));
        }
        for (header, body) in chain.headers().iter().zip(&bodies) {
            if header.number() != body.block_number() || header.hash() != body.block_hash() {
                return Err(DerivationError::InvalidEvidence(
                    "header/body identity mismatch",
                ));
            }
        }
        Ok(Self { chain, bodies })
    }

    pub fn chain(&self) -> &VerifiedHeaderChain {
        &self.chain
    }

    pub fn bodies(&self) -> &[VerifiedBlockBody] {
        &self.bodies
    }

    fn transaction_by_hash(&self, hash: B256) -> Option<&VerifiedTransactionReceipt> {
        self.bodies
            .iter()
            .flat_map(VerifiedBlockBody::transactions)
            .find(|transaction| transaction.transaction_hash() == hash)
    }
}

/// Derive canonical type-0x7e transactions from finalized L1 bridge events.
///
/// The caller must supply every matching settlement event in the contiguous
/// `canonical_blocks` range. The independent L1-first verifier separately
/// proves completeness from receipt roots; this builder's job is to make the
/// producer path deterministic and fail closed on malformed/reordered input.
pub fn derive_l1_origin_transactions_v1(
    context: &L1OriginDerivationContextV1,
    events: &[CanonicalL1EventV1],
) -> Result<DerivedL1OriginTransactionsV1, DerivationError> {
    if context.l1_chain_id == 0
        || context.l2_chain_id == 0
        || context.settlement_contract.is_zero()
        || context.l2_bridge.is_zero()
        || context.canonical_blocks.is_empty()
    {
        return Err(DerivationError::InvalidEvidence(
            "invalid L1-origin derivation context",
        ));
    }
    if events.len() > MAX_L1_ORIGIN_EVENTS_V1 {
        return Err(DerivationError::InvalidEvidence(
            "L1-origin event count exceeds protocol bound",
        ));
    }

    let mut canonical_blocks = HashMap::with_capacity(context.canonical_blocks.len());
    for (index, block) in context.canonical_blocks.iter().enumerate() {
        if block.hash.is_zero()
            || index > 0
                && block.number
                    != context.canonical_blocks[index - 1]
                        .number
                        .checked_add(1)
                        .ok_or(DerivationError::InvalidEvidence(
                            "canonical L1 block number overflow",
                        ))?
        {
            return Err(DerivationError::InvalidEvidence(
                "canonical L1 block range is not contiguous",
            ));
        }
        if canonical_blocks.insert(block.number, block.hash).is_some() {
            return Err(DerivationError::InvalidEvidence(
                "duplicate canonical L1 block number",
            ));
        }
    }
    let origin = context
        .canonical_blocks
        .last()
        .ok_or(DerivationError::InvalidEvidence(
            "missing terminal canonical L1 block",
        ))?;
    if let Some(cursor) = &context.previous_deposit_source {
        if cursor.block_hash.is_zero()
            || cursor.transaction_hash.is_zero()
            || cursor.block_number > origin.number
            || canonical_blocks
                .get(&cursor.block_number)
                .is_some_and(|hash| hash != &cursor.block_hash)
        {
            return Err(DerivationError::InvalidEvidence(
                "invalid previous deposit cursor",
            ));
        }
    }

    let mut deposits = Vec::new();
    let mut forced_calls = Vec::new();
    let mut previous_source_order = None;
    let mut source_positions = HashSet::with_capacity(events.len());
    let mut source_hashes = HashSet::with_capacity(events.len());

    for event in events {
        let order = source_order(&event.source);
        if previous_source_order.is_some_and(|previous| order <= previous) {
            return Err(DerivationError::InvalidEvent(
                "L1 events are not in strict canonical order",
            ));
        }
        previous_source_order = Some(order);
        if !source_positions.insert(order) {
            return Err(DerivationError::InvalidEvent(
                "duplicate L1 event source position",
            ));
        }
        if !event.receipt_success
            || event.address != context.settlement_contract
            || event.source.transaction_hash.is_zero()
            || canonical_blocks.get(&event.source.block_number) != Some(&event.source.block_hash)
            || event.topics.is_empty()
        {
            return Err(DerivationError::InvalidEvent(
                "event is not from a successful canonical settlement receipt",
            ));
        }

        if event.topics[0] == deposit_event_topic() {
            if source_after_cursor(&event.source, context.previous_deposit_source.as_ref()) {
                let record = decode_deposit_event(
                    &DerivationContextV1 {
                        l1_chain_id: context.l1_chain_id,
                        l2_chain_id: context.l2_chain_id,
                        settlement_contract: context.settlement_contract,
                        l2_bridge: context.l2_bridge,
                        // Unused by event decoding.
                        previous_batch_hash: B256::ZERO,
                        previous_deposit_source: None,
                        event_scan_start: context.canonical_blocks[0].number,
                        origin_max_transactions_per_block: 1,
                        origin_max_gas_per_block: u64::MAX,
                    },
                    event.source.clone(),
                    &event.topics,
                    &event.data,
                )?;
                if deposits.len() >= MAX_FP_DEPOSITS_V3 {
                    return Err(DerivationError::InvalidEvent(
                        "deposit count exceeds codec bound",
                    ));
                }
                if !source_hashes.insert(record.source_hash) {
                    return Err(DerivationError::InvalidEvent(
                        "duplicate L1-origin source hash",
                    ));
                }
                deposits.push(record);
            }
        } else if event.topics[0] == forced_event_topic() {
            let record = decode_forced_event(
                &DerivationContextV1 {
                    l1_chain_id: context.l1_chain_id,
                    l2_chain_id: context.l2_chain_id,
                    settlement_contract: context.settlement_contract,
                    l2_bridge: context.l2_bridge,
                    previous_batch_hash: B256::ZERO,
                    previous_deposit_source: None,
                    event_scan_start: context.canonical_blocks[0].number,
                    origin_max_transactions_per_block: 1,
                    origin_max_gas_per_block: u64::MAX,
                },
                event.source.clone(),
                &event.topics,
                &event.data,
            )?;
            if record.queue_index >= context.forced_queue_start {
                if forced_calls.len() >= MAX_FP_FORCED_CALLS_V3 {
                    return Err(DerivationError::InvalidEvent(
                        "forced-call count exceeds codec bound",
                    ));
                }
                let expected_queue_index = context
                    .forced_queue_start
                    .checked_add(forced_calls.len() as u64)
                    .ok_or(DerivationError::InvalidEvent("forced queue overflow"))?;
                if record.queue_index != expected_queue_index {
                    return Err(DerivationError::InvalidEvent(
                        "forced queue is not contiguous from persisted head",
                    ));
                }
                if !source_hashes.insert(record.source_hash) {
                    return Err(DerivationError::InvalidEvent(
                        "duplicate L1-origin source hash",
                    ));
                }
                forced_calls.push(record);
            }
        } else {
            return Err(DerivationError::InvalidEvent(
                "unsupported settlement event topic",
            ));
        }
    }

    let mut transactions = Vec::with_capacity(deposits.len() + forced_calls.len());
    let mut transaction_hashes = Vec::with_capacity(transactions.capacity());
    let mut total_gas_limit = 0u64;
    for (index, deposit) in deposits.iter_mut().enumerate() {
        deposit.transaction_index = u32::try_from(index)
            .map_err(|_| DerivationError::InvalidEvent("deposit transaction index overflow"))?;
        let native = deposit.message.l1_token.is_zero();
        let transaction = L1OriginTransactionV1 {
            source_hash: deposit.source_hash,
            from: system_depositor_v1(),
            to: context.l2_bridge,
            mint: if native {
                deposit.message.amount
            } else {
                U256::ZERO
            },
            value: if native {
                deposit.message.amount
            } else {
                U256::ZERO
            },
            gas_limit: deposit.gas_limit,
            data: deposit.message.process_deposit_calldata()?,
        };
        let encoded = transaction.encode()?;
        transaction_hashes.push(transaction.hash()?);
        transactions.push(CanonicalTransactionV3 {
            kind: TransactionKindV3::Deposit,
            encoded,
        });
        total_gas_limit =
            total_gas_limit
                .checked_add(deposit.gas_limit)
                .ok_or(DerivationError::InvalidEvent(
                    "L1-origin gas limit overflow",
                ))?;
    }
    for (position, forced) in forced_calls.iter_mut().enumerate() {
        let index = deposits
            .len()
            .checked_add(position)
            .ok_or(DerivationError::InvalidEvent(
                "forced transaction index overflow",
            ))?;
        forced.transaction_index = u32::try_from(index)
            .map_err(|_| DerivationError::InvalidEvent("forced transaction index overflow"))?;
        let transaction = L1OriginTransactionV1 {
            source_hash: forced.source_hash,
            from: forced.enqueuer,
            to: forced.target,
            mint: U256::ZERO,
            value: U256::ZERO,
            gas_limit: forced.gas_limit,
            data: forced.data.clone(),
        };
        let encoded = transaction.encode()?;
        transaction_hashes.push(transaction.hash()?);
        transactions.push(CanonicalTransactionV3 {
            kind: TransactionKindV3::Forced,
            encoded,
        });
        total_gas_limit =
            total_gas_limit
                .checked_add(forced.gas_limit)
                .ok_or(DerivationError::InvalidEvent(
                    "L1-origin gas limit overflow",
                ))?;
    }

    let forced_queue_end = context
        .forced_queue_start
        .checked_add(forced_calls.len() as u64)
        .ok_or(DerivationError::InvalidEvent("forced queue overflow"))?;
    let last_deposit_source = deposits
        .last()
        .map(|deposit| deposit.source.clone())
        .or_else(|| context.previous_deposit_source.clone());

    Ok(DerivedL1OriginTransactionsV1 {
        l1_origin_number: origin.number,
        l1_origin_hash: origin.hash,
        transactions,
        transaction_hashes,
        deposits,
        forced_calls,
        last_deposit_source,
        forced_queue_start: context.forced_queue_start,
        forced_queue_end,
        total_gas_limit,
    })
}

pub fn verify_blob_batch_v1<V: BlobKzgVerifier>(
    l1: &VerifiedL1DataV1,
    context: &DerivationContextV1,
    batch_transaction_hash: B256,
    sidecars: &[BlobSidecarV1],
    kzg: &V,
) -> Result<VerifiedDerivedBatchV1, DerivationError> {
    validate_context(l1, context)?;
    let submission = l1
        .transaction_by_hash(batch_transaction_hash)
        .ok_or(DerivationError::BatchTransactionNotFound)?;
    if submission.success() != Some(true) {
        return Err(DerivationError::InvalidBatchTransaction(
            "submission receipt is not successful",
        ));
    }
    let blob_transaction = decode_blob_transaction(submission.transaction())?;
    if blob_transaction.chain_id != context.l1_chain_id
        || blob_transaction.to != context.settlement_contract
    {
        return Err(DerivationError::InvalidBatchTransaction(
            "chain or settlement destination mismatch",
        ));
    }
    let header = decode_submit_batch_blob_calldata_v5(&blob_transaction.input)?;
    if header.l1_chain_id != U256::from(context.l1_chain_id)
        || header.l2_chain_id != U256::from(context.l2_chain_id)
        || header.settlement_contract != context.settlement_contract
        || header.parent_batch_hash != context.previous_batch_hash
        || header.codec_version != U256::from(FP_CODEC_VERSION_V3)
        || header.compression_version != U256::from(COMPRESSION_VERSION_ZSTD_V1)
        || header.da_mode != U256::from(DA_MODE_BLOB)
    {
        return Err(DerivationError::InvalidBatchTransaction(
            "header topology or version mismatch",
        ));
    }

    let compressed_payload = verify_and_reconstruct_blob_payload(
        &header,
        &blob_transaction.blob_versioned_hashes,
        sidecars,
        kzg,
    )?;
    let maximum = u256_to_usize(header.uncompressed_byte_size, "uncompressed size")?;
    if maximum == 0 || maximum > MAX_FP_BATCH_SIZE_V3 {
        return Err(DerivationError::InvalidArtifact(
            "uncompressed size exceeds codec bound",
        ));
    }
    let uncompressed_artifact = decompress_zstd_bounded(&compressed_payload, maximum)
        .map_err(|error| DerivationError::Codec(error.to_string()))?;
    if uncompressed_artifact.len() != maximum
        || keccak256(&uncompressed_artifact) != header.uncompressed_data_hash
    {
        return Err(DerivationError::InvalidArtifact(
            "uncompressed size or hash mismatch",
        ));
    }
    let batch = decode_fault_proof_batch_v3(&uncompressed_artifact)
        .map_err(|error| DerivationError::Codec(error.to_string()))?;
    verify_header_against_artifact(&header, &batch)?;
    let last_included_deposit_source = verify_l1_events_against_artifact(l1, context, &batch)?;

    Ok(VerifiedDerivedBatchV1 {
        header,
        batch,
        batch_transaction_hash,
        compressed_payload,
        uncompressed_artifact,
        last_included_deposit_source,
    })
}

pub fn verify_and_reconstruct_blob_payload<V: BlobKzgVerifier>(
    header: &BatchHeaderV5,
    transaction_hashes: &[B256],
    sidecars: &[BlobSidecarV1],
    kzg: &V,
) -> Result<Vec<u8>, DerivationError> {
    let expected_size = u256_to_usize(header.compressed_byte_size, "compressed size")?;
    let header_count = u256_to_usize(header.da_blob_count, "blob count")?;
    if expected_size == 0
        || transaction_hashes.is_empty()
        || transaction_hashes.len() != sidecars.len()
        || transaction_hashes.len() != header_count
        || sidecars.len() > 6
    {
        return Err(DerivationError::InvalidBlob("count or size mismatch"));
    }
    let minimal_count = (expected_size + 1).div_ceil(PAYLOAD_BYTES_PER_BLOB);
    if minimal_count != sidecars.len() {
        return Err(DerivationError::InvalidBlob("non-minimal blob count"));
    }
    if blob_set_commitment_v1(transaction_hashes)? != header.da_commitment {
        return Err(DerivationError::InvalidBlob(
            "versioned-hash commitment mismatch",
        ));
    }

    let mut payload = Vec::with_capacity(sidecars.len() * PAYLOAD_BYTES_PER_BLOB);
    for (index, (sidecar, expected_hash)) in sidecars.iter().zip(transaction_hashes).enumerate() {
        let mut digest = Sha256::digest(sidecar.commitment);
        digest[0] = 1;
        if &digest[..] != expected_hash.as_slice() {
            return Err(DerivationError::InvalidBlob(
                "commitment/versioned-hash mismatch",
            ));
        }
        match kzg.verify_blob_kzg_proof(&sidecar.blob, &sidecar.commitment, &sidecar.proof) {
            Ok(true) => {}
            Ok(false) => return Err(DerivationError::KzgProofFailed(index)),
            Err(reason) => {
                return Err(DerivationError::KzgVerifierFailed { index, reason });
            }
        }
        for field in sidecar.blob.chunks_exact(32) {
            if field[0] != 0 {
                return Err(DerivationError::InvalidBlob("non-canonical field element"));
            }
            payload.extend_from_slice(&field[1..]);
        }
    }
    if payload.get(expected_size).copied() != Some(0x80)
        || payload[expected_size + 1..].iter().any(|byte| *byte != 0)
    {
        return Err(DerivationError::InvalidBlob(
            "non-canonical Viem blob padding",
        ));
    }
    payload.truncate(expected_size);
    if keccak256(&payload) != header.compressed_data_hash {
        return Err(DerivationError::InvalidBlob(
            "compressed payload hash mismatch",
        ));
    }
    Ok(payload)
}

fn validate_context(
    l1: &VerifiedL1DataV1,
    context: &DerivationContextV1,
) -> Result<(), DerivationError> {
    if context.l1_chain_id == 0
        || context.l2_chain_id == 0
        || context.settlement_contract.is_zero()
        || context.l2_bridge.is_zero()
        || context.previous_batch_hash.is_zero()
        || context.origin_max_transactions_per_block == 0
        || context.origin_max_transactions_per_block > 10_000
        || context.origin_max_gas_per_block < 21_000
        || context.origin_max_gas_per_block > 100_000_000
    {
        return Err(DerivationError::InvalidEvidence(
            "invalid derivation context",
        ));
    }
    if l1.chain.headers().first().map(|header| header.number()) != Some(context.event_scan_start) {
        return Err(DerivationError::InvalidEvidence(
            "event scan does not start at context boundary",
        ));
    }
    Ok(())
}

fn verify_header_against_artifact(
    header: &BatchHeaderV5,
    batch: &FaultProofBatchV3,
) -> Result<(), DerivationError> {
    let commitments = artifact_commitments_v3(batch)
        .map_err(|error| DerivationError::Codec(error.to_string()))?;
    let terminal_block_hash = batch
        .blocks
        .last()
        .map(|block| block.claimed_block_hash)
        .ok_or(DerivationError::HeaderMismatch("missing terminal block"))?;
    if header.batch_number != U256::from(batch.batch_number)
        || header.l2_start_block != U256::from(batch.l2_start_block)
        || header.l2_end_block != U256::from(batch.l2_end_block)
        || header.l1_origin_number != U256::from(batch.l1_origin_number)
        || header.l1_origin_hash != batch.l1_origin_hash
        || header.pre_state_root != batch.agreed_pre_state_root
        || header.post_state_root != batch.claimed_post_state_root
        || header.l2_end_block_hash != terminal_block_hash
        || header.config_version != U256::from(batch.config_version)
        || header.config_hash != batch.config_hash
        || header.transactions_root != commitments.transactions_root
        || header.transaction_count != U256::from(commitments.transaction_count)
        || header.withdrawals_root != commitments.withdrawals_root
        || header.withdrawal_count != U256::from(commitments.withdrawal_count)
        || header.forced_queue_start != U256::from(batch.forced_queue_start)
        || header.forced_transactions_consumed != U256::from(batch.forced_queue_end)
        || header.forced_transactions_root != commitments.forced_transactions_root
        || header.forced_transaction_count != U256::from(commitments.forced_transaction_count)
    {
        return Err(DerivationError::HeaderMismatch(
            "header fields or derived roots differ",
        ));
    }
    Ok(())
}

#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct OriginSelectionV1 {
    deposit_count: usize,
    forced_count: usize,
    gas_limit: u64,
    available_deposit_backlog: bool,
    available_forced_backlog: bool,
}

/// Pure mirror of the producer's frozen origin-lane policy. Forced calls
/// reserve capacity first when allowed, while the encoded transaction order
/// remains deposits, forced calls, then user transactions.
#[cfg(test)]
fn select_origin_prefix_v1(
    deposits: &[DepositRecordV1],
    forced: &[ForcedCallRecordV1],
    l1_origin_number: u64,
    allow_forced: bool,
    maximum_transactions: u32,
    maximum_gas: u64,
) -> Result<OriginSelectionV1, DerivationError> {
    if maximum_transactions == 0
        || maximum_transactions > 10_000
        || !(21_000..=100_000_000).contains(&maximum_gas)
    {
        return Err(DerivationError::InvalidEvidence(
            "invalid origin selection bounds",
        ));
    }
    let maximum_transactions = maximum_transactions as usize;
    let mut forced_count = 0usize;
    let mut deposit_count = 0usize;
    let mut gas_limit = 0u64;

    if allow_forced {
        while forced_count < forced.len() && forced_count < maximum_transactions {
            let candidate = &forced[forced_count];
            if candidate.source.block_number > l1_origin_number {
                break;
            }
            let next = gas_limit
                .checked_add(candidate.gas_limit)
                .ok_or(DerivationError::EventMismatch("origin gas overflow"))?;
            if next > maximum_gas {
                break;
            }
            gas_limit = next;
            forced_count += 1;
        }
        if forced
            .first()
            .is_some_and(|record| record.source.block_number <= l1_origin_number)
            && forced_count == 0
        {
            return Err(DerivationError::EventMismatch(
                "first eligible forced call cannot fit origin bounds",
            ));
        }
    }

    while deposit_count < deposits.len() && forced_count + deposit_count < maximum_transactions {
        let candidate = &deposits[deposit_count];
        if candidate.source.block_number > l1_origin_number {
            break;
        }
        let next = gas_limit
            .checked_add(candidate.gas_limit)
            .ok_or(DerivationError::EventMismatch("origin gas overflow"))?;
        if next > maximum_gas {
            break;
        }
        gas_limit = next;
        deposit_count += 1;
    }
    if deposits
        .first()
        .is_some_and(|record| record.source.block_number <= l1_origin_number)
        && deposit_count == 0
        && forced_count == 0
    {
        return Err(DerivationError::EventMismatch(
            "first eligible deposit cannot fit origin bounds",
        ));
    }

    Ok(OriginSelectionV1 {
        deposit_count,
        forced_count,
        gas_limit,
        available_deposit_backlog: deposits
            .get(deposit_count)
            .is_some_and(|record| record.source.block_number <= l1_origin_number),
        available_forced_backlog: allow_forced
            && forced
                .get(forced_count)
                .is_some_and(|record| record.source.block_number <= l1_origin_number),
    })
}

fn verify_l1_events_against_artifact(
    l1: &VerifiedL1DataV1,
    context: &DerivationContextV1,
    batch: &FaultProofBatchV3,
) -> Result<Option<L1SourcePositionV1>, DerivationError> {
    if !l1
        .chain()
        .contains(batch.l1_origin_number, batch.l1_origin_hash)
    {
        return Err(DerivationError::InvalidEvidence(
            "batch L1 origin is outside the verified chain",
        ));
    }
    let mut deposits = Vec::new();
    let mut forced = Vec::new();
    for body in l1.bodies() {
        if body.block_number() > batch.l1_origin_number {
            continue;
        }
        let mut block_log_index = 0u32;
        for transaction in body.transactions() {
            for log in transaction.logs() {
                let log_index = block_log_index;
                block_log_index = block_log_index
                    .checked_add(1)
                    .ok_or(DerivationError::InvalidEvent("block log index overflow"))?;
                if transaction.success() != Some(true)
                    || log.address != context.settlement_contract
                    || log.topics.is_empty()
                {
                    continue;
                }
                let source = L1SourcePositionV1 {
                    block_number: transaction.block_number(),
                    transaction_index: u32::try_from(transaction.transaction_index())
                        .map_err(|_| DerivationError::InvalidEvent("transaction index overflow"))?,
                    log_index,
                    block_hash: transaction.block_hash(),
                    transaction_hash: transaction.transaction_hash(),
                };
                if log.topics[0] == deposit_event_topic() {
                    if source_after_cursor(&source, context.previous_deposit_source.as_ref()) {
                        deposits.push(decode_deposit_event(
                            context,
                            source,
                            &log.topics,
                            &log.data,
                        )?);
                    }
                } else if log.topics[0] == forced_event_topic() {
                    let record = decode_forced_event(context, source, &log.topics, &log.data)?;
                    if record.queue_index >= batch.forced_queue_start
                        && record.queue_index < batch.forced_queue_end
                    {
                        forced.push(record);
                    }
                }
            }
        }
    }

    let artifact_deposits: Vec<&DepositRecordV1> = batch
        .blocks
        .iter()
        .flat_map(|block| block.deposits.iter())
        .collect();
    // A bounded L2 block or batch may consume only a strict canonical prefix
    // of a larger finalized L1 deposit backlog. Requiring equality here would
    // make a single busy L1 block impossible to derive once its deposits exceed
    // one L2 block's gas/transaction cap. Prefix equality still prevents skip,
    // reorder, duplication, or substitution; the returned cursor chains the
    // next independently verified batch to the exact consumed source.
    if artifact_deposits.len() > deposits.len() {
        return Err(DerivationError::EventMismatch(
            "artifact deposit count exceeds canonical L1 prefix",
        ));
    }
    for (derived, actual) in deposits.iter().zip(&artifact_deposits) {
        let mut expected = derived.clone();
        expected.transaction_index = actual.transaction_index;
        if &expected != *actual {
            return Err(DerivationError::EventMismatch("deposit record differs"));
        }
        let actual_block = batch
            .blocks
            .iter()
            .position(|block| block.deposits.iter().any(|record| record == &expected))
            .ok_or(DerivationError::EventMismatch("deposit missing from block"))?;
        if batch.blocks[actual_block].l1_origin_number < expected.source.block_number {
            return Err(DerivationError::EventMismatch(
                "deposit assigned before its L1 origin",
            ));
        }
    }

    let artifact_forced: Vec<&ForcedCallRecordV1> = batch
        .blocks
        .iter()
        .flat_map(|block| block.forced_calls.iter())
        .collect();
    if forced.len() != artifact_forced.len() {
        return Err(DerivationError::EventMismatch("forced-call count differs"));
    }
    for (expected, actual) in forced.iter().zip(artifact_forced) {
        if !forced_call_equal_ignoring_result(expected, actual) {
            return Err(DerivationError::EventMismatch("forced-call record differs"));
        }
    }
    Ok(artifact_deposits
        .last()
        .map(|deposit| deposit.source.clone())
        .or_else(|| context.previous_deposit_source.clone()))
}

fn decode_deposit_event(
    context: &DerivationContextV1,
    source: L1SourcePositionV1,
    topics: &[B256],
    data: &[u8],
) -> Result<DepositRecordV1, DerivationError> {
    if topics.len() != 4 || data.len() != 5 * 32 {
        return Err(DerivationError::InvalidEvent(
            "invalid DepositEnqueued shape",
        ));
    }
    let deposit_id = topics[1];
    let nonce = U256::from_be_slice(topics[2].as_slice());
    let from = topic_address(topics[3])?;
    let message = DepositMessageV1 {
        source_chain_id: U256::from(context.l1_chain_id),
        destination_chain_id: U256::from(context.l2_chain_id),
        l1_bridge: context.settlement_contract,
        l2_bridge: context.l2_bridge,
        nonce,
        to: word_address(word(data, 0)?)?,
        l1_token: word_address(word(data, 1)?)?,
        l2_token: word_address(word(data, 2)?)?,
        amount: U256::from_be_slice(word(data, 3)?),
        from,
    };
    let format = word_u64(word(data, 4)?)?;
    if format != u64::from(DEPOSIT_FORMAT_VERSION_V1) || message.hash() != deposit_id {
        return Err(DerivationError::InvalidEvent(
            "deposit format or identity mismatch",
        ));
    }
    message.validate()?;
    let source_hash = DepositSourceV1 {
        l1_chain_id: U256::from(context.l1_chain_id),
        l1_bridge: context.settlement_contract,
        l1_block_hash: source.block_hash,
        l1_transaction_hash: source.transaction_hash,
        l1_log_index: U256::from(source.log_index),
        deposit_id,
    }
    .hash()?;
    Ok(DepositRecordV1 {
        transaction_index: 0, // Assigned and normalized below.
        gas_limit: DEPOSIT_GAS_LIMIT_V1,
        source,
        message,
        deposit_id,
        source_hash,
    })
}

fn decode_forced_event(
    context: &DerivationContextV1,
    source: L1SourcePositionV1,
    topics: &[B256],
    data: &[u8],
) -> Result<ForcedCallRecordV1, DerivationError> {
    if topics.len() != 4 || data.len() < 7 * 32 {
        return Err(DerivationError::InvalidEvent(
            "invalid ForcedCallEnqueued shape",
        ));
    }
    let queue_index = topic_u64(topics[1])?;
    let queue_id = topics[2];
    let enqueuer = topic_address(topics[3])?;
    let target = word_address(word(data, 0)?)?;
    let gas_limit = word_u64(word(data, 1)?)?;
    let _enqueued_at = word_u64(word(data, 2)?)?;
    let _deadline = word_u64(word(data, 3)?)?;
    let format = word_u64(word(data, 4)?)?;
    let offset = word_u64(word(data, 5)?)? as usize;
    if format != u64::from(FORCED_FORMAT_VERSION_V2) || offset != 6 * 32 {
        return Err(DerivationError::InvalidEvent(
            "forced format or dynamic offset mismatch",
        ));
    }
    let length = word_u64(word(data, 6)?)? as usize;
    let padded = length
        .checked_add(31)
        .map(|value| value / 32 * 32)
        .ok_or(DerivationError::InvalidEvent("forced data length overflow"))?;
    if length > 128 * 1024 || data.len() != 7 * 32 + padded {
        return Err(DerivationError::InvalidEvent("forced data size mismatch"));
    }
    let call_data = data[7 * 32..7 * 32 + length].to_vec();
    if data[7 * 32 + length..].iter().any(|byte| *byte != 0) {
        return Err(DerivationError::InvalidEvent("non-zero forced ABI padding"));
    }
    let call = ForcedCallV2 {
        l1_chain_id: U256::from(context.l1_chain_id),
        l2_chain_id: U256::from(context.l2_chain_id),
        settlement_contract: context.settlement_contract,
        queue_index: U256::from(queue_index),
        enqueuer,
        target,
        gas_limit,
        data_hash: keccak256(&call_data),
    };
    call.validate()?;
    let call_hash = call.hash();
    if call_hash != queue_id {
        return Err(DerivationError::InvalidEvent(
            "forced queue identity mismatch",
        ));
    }
    let source_hash = ForcedSourceV1 {
        l1_chain_id: U256::from(context.l1_chain_id),
        settlement_contract: context.settlement_contract,
        l1_block_hash: source.block_hash,
        l1_transaction_hash: source.transaction_hash,
        l1_log_index: U256::from(source.log_index),
        queue_index: U256::from(queue_index),
        call_hash,
    }
    .hash()?;
    Ok(ForcedCallRecordV1 {
        transaction_index: 0, // Compared separately from the execution result.
        source,
        queue_index,
        enqueuer,
        target,
        gas_limit,
        data: call_data,
        call_hash,
        source_hash,
        result: teqoin_batch_codec::ForcedExecutionResultV1 {
            success: false,
            gas_used: 0,
            return_data_hash: B256::ZERO,
        },
    })
}

fn forced_call_equal_ignoring_result(
    expected: &ForcedCallRecordV1,
    actual: &ForcedCallRecordV1,
) -> bool {
    expected.source == actual.source
        && expected.queue_index == actual.queue_index
        && expected.enqueuer == actual.enqueuer
        && expected.target == actual.target
        && expected.gas_limit == actual.gas_limit
        && expected.data == actual.data
        && expected.call_hash == actual.call_hash
        && expected.source_hash == actual.source_hash
}

fn source_after_cursor(source: &L1SourcePositionV1, cursor: Option<&L1SourcePositionV1>) -> bool {
    cursor.is_none_or(|cursor| source_order(source) > source_order(cursor))
}

fn source_order(source: &L1SourcePositionV1) -> (u64, u32, u32) {
    (
        source.block_number,
        source.transaction_index,
        source.log_index,
    )
}

fn deposit_event_topic() -> B256 {
    keccak256(b"DepositEnqueued(bytes32,uint256,address,address,address,address,uint256,uint16)")
}

fn forced_event_topic() -> B256 {
    keccak256(
        b"ForcedCallEnqueued(uint256,bytes32,address,address,uint64,uint64,uint64,uint16,bytes)",
    )
}

fn word(data: &[u8], index: usize) -> Result<&[u8], DerivationError> {
    let start = index
        .checked_mul(32)
        .ok_or(DerivationError::InvalidEvent("ABI word overflow"))?;
    data.get(start..start + 32)
        .ok_or(DerivationError::InvalidEvent("truncated ABI word"))
}

fn word_address(word: &[u8]) -> Result<Address, DerivationError> {
    if word.len() != 32 || word[..12].iter().any(|byte| *byte != 0) {
        return Err(DerivationError::InvalidEvent("non-canonical ABI address"));
    }
    Ok(Address::from_slice(&word[12..]))
}

fn topic_address(topic: B256) -> Result<Address, DerivationError> {
    word_address(topic.as_slice())
}

fn word_u64(word: &[u8]) -> Result<u64, DerivationError> {
    if word.len() != 32 || word[..24].iter().any(|byte| *byte != 0) {
        return Err(DerivationError::InvalidEvent("ABI integer exceeds u64"));
    }
    Ok(u64::from_be_bytes(word[24..].try_into().map_err(|_| {
        DerivationError::InvalidEvent("invalid ABI u64")
    })?))
}

fn topic_u64(topic: B256) -> Result<u64, DerivationError> {
    word_u64(topic.as_slice())
}

fn u256_to_usize(value: U256, field: &'static str) -> Result<usize, DerivationError> {
    if value > U256::from(usize::MAX) {
        return Err(DerivationError::InvalidArtifact(field));
    }
    Ok(value.to::<usize>())
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_rlp::Header;
    use teqoin_batch_codec::{
        encode_fault_proof_batch_v3, CanonicalTransactionV3, ExecutionBlockV3,
        ForcedExecutionResultV1, TransactionKindV3,
    };
    use teqoin_commitments::{system_depositor_v1, L1OriginTransactionV1, WithdrawalMessageV3};
    use teqoin_compression::compress_zstd;
    use teqoin_l1_proof::{
        ordered_trie_root, verify_complete_block_body, verify_execution_header,
        VerifiedExecutionHeader,
    };

    struct AcceptKzg;

    impl BlobKzgVerifier for AcceptKzg {
        fn verify_blob_kzg_proof(
            &self,
            _blob: &[u8; BLOB_BYTES],
            _commitment: &[u8; 48],
            proof: &[u8; 48],
        ) -> Result<bool, String> {
            Ok(proof == &[0x44; 48])
        }
    }

    struct Fixture {
        l1: VerifiedL1DataV1,
        context: DerivationContextV1,
        batch_transaction_hash: B256,
        sidecars: Vec<BlobSidecarV1>,
        expected_batch: FaultProofBatchV3,
    }

    fn address(byte: u8) -> Address {
        Address::from([byte; 20])
    }

    fn hash(byte: u8) -> B256 {
        B256::from([byte; 32])
    }

    fn rlp_bytes(value: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        Header {
            list: false,
            payload_length: value.len(),
        }
        .encode(&mut out);
        out.extend_from_slice(value);
        out
    }

    fn rlp_u64(value: u64) -> Vec<u8> {
        alloy_rlp::encode(value)
    }

    fn rlp_list(items: &[Vec<u8>]) -> Vec<u8> {
        let payload_length = items.iter().map(Vec::len).sum();
        let mut out = Vec::new();
        Header {
            list: true,
            payload_length,
        }
        .encode(&mut out);
        for item in items {
            out.extend_from_slice(item);
        }
        out
    }

    fn word_u256(value: U256) -> Vec<u8> {
        value.to_be_bytes::<32>().to_vec()
    }

    fn word_address(value: Address) -> Vec<u8> {
        let mut out = vec![0u8; 12];
        out.extend_from_slice(value.as_slice());
        out
    }

    fn topic_address(value: Address) -> B256 {
        B256::from_slice(&word_address(value))
    }

    fn receipt(typed: Option<u8>, logs: &[(Address, Vec<B256>, Vec<u8>)]) -> Vec<u8> {
        let logs: Vec<Vec<u8>> = logs
            .iter()
            .map(|(address, topics, data)| {
                let topics: Vec<Vec<u8>> = topics
                    .iter()
                    .map(|topic| rlp_bytes(topic.as_slice()))
                    .collect();
                rlp_list(&[
                    rlp_bytes(address.as_slice()),
                    rlp_list(&topics),
                    rlp_bytes(data),
                ])
            })
            .collect();
        let payload = rlp_list(&[
            rlp_u64(1),
            rlp_u64(100_000),
            rlp_bytes(&[0u8; 256]),
            rlp_list(&logs),
        ]);
        match typed {
            Some(transaction_type) => {
                let mut encoded = vec![transaction_type];
                encoded.extend_from_slice(&payload);
                encoded
            }
            None => payload,
        }
    }

    fn execution_header(
        parent_hash: B256,
        transaction_root: B256,
        receipts_root: B256,
        number: u64,
        timestamp: u64,
    ) -> Vec<u8> {
        // Keep the fixture structurally valid as a Cancun execution header.
        // Consensus verification intentionally reads only committed fields, but
        // malformed placeholder encodings here can hide parser regressions.
        let fields = vec![
            rlp_bytes(parent_hash.as_slice()),
            rlp_bytes(hash(0xa1).as_slice()),
            rlp_bytes(&[0u8; 20]),
            rlp_bytes(hash(0xa2).as_slice()),
            rlp_bytes(transaction_root.as_slice()),
            rlp_bytes(receipts_root.as_slice()),
            rlp_bytes(&[0u8; 256]),
            rlp_u64(0),
            rlp_u64(number),
            rlp_u64(30_000_000),
            rlp_u64(0),
            rlp_u64(timestamp),
            rlp_bytes(&[]),
            rlp_bytes(hash(0xa3).as_slice()),
            rlp_bytes(&[0u8; 8]),
            rlp_u64(1),
            rlp_bytes(hash(0xa4).as_slice()),
            rlp_u64(0),
            rlp_u64(0),
            rlp_bytes(hash(0xa5).as_slice()),
        ];
        rlp_list(&fields)
    }

    fn verify_header(
        parent_hash: B256,
        transactions: &[Vec<u8>],
        receipts: &[Vec<u8>],
        number: u64,
    ) -> VerifiedExecutionHeader {
        let raw = execution_header(
            parent_hash,
            ordered_trie_root(transactions),
            ordered_trie_root(receipts),
            number,
            1_700_000_000 + number,
        );
        verify_execution_header(&raw, keccak256(&raw)).unwrap()
    }

    fn legacy_transaction(tag: u8) -> Vec<u8> {
        rlp_list(&[rlp_u64(u64::from(tag))])
    }

    fn blob_transaction(to: Address, input: &[u8], versioned_hash: B256) -> Vec<u8> {
        let fields = vec![
            rlp_u64(11_155_111),
            rlp_u64(0),
            rlp_u64(1),
            rlp_u64(2),
            rlp_u64(500_000),
            rlp_bytes(to.as_slice()),
            rlp_u64(0),
            rlp_bytes(input),
            rlp_list(&[]),
            rlp_u64(3),
            rlp_list(&[rlp_bytes(versioned_hash.as_slice())]),
            rlp_u64(0),
            rlp_u64(1),
            rlp_u64(2),
        ];
        let mut encoded = vec![3];
        encoded.extend_from_slice(&rlp_list(&fields));
        encoded
    }

    fn deposit_event(message: &DepositMessageV1) -> (Address, Vec<B256>, Vec<u8>) {
        let mut data = Vec::with_capacity(5 * 32);
        data.extend_from_slice(&word_address(message.to));
        data.extend_from_slice(&word_address(message.l1_token));
        data.extend_from_slice(&word_address(message.l2_token));
        data.extend_from_slice(&word_u256(message.amount));
        data.extend_from_slice(&word_u256(U256::from(DEPOSIT_FORMAT_VERSION_V1)));
        (
            message.l1_bridge,
            vec![
                deposit_event_topic(),
                message.hash(),
                B256::from(message.nonce.to_be_bytes::<32>()),
                topic_address(message.from),
            ],
            data,
        )
    }

    fn forced_event(call: &ForcedCallV2, data_bytes: &[u8]) -> (Address, Vec<B256>, Vec<u8>) {
        let mut data = Vec::new();
        data.extend_from_slice(&word_address(call.target));
        data.extend_from_slice(&word_u256(U256::from(call.gas_limit)));
        data.extend_from_slice(&word_u256(U256::from(1_699_999_000u64)));
        data.extend_from_slice(&word_u256(U256::from(1_700_010_000u64)));
        data.extend_from_slice(&word_u256(U256::from(FORCED_FORMAT_VERSION_V2)));
        data.extend_from_slice(&word_u256(U256::from(6 * 32)));
        data.extend_from_slice(&word_u256(U256::from(data_bytes.len())));
        data.extend_from_slice(data_bytes);
        data.resize(7 * 32 + data_bytes.len().div_ceil(32) * 32, 0);
        (
            call.settlement_contract,
            vec![
                forced_event_topic(),
                B256::from(call.queue_index.to_be_bytes::<32>()),
                call.hash(),
                topic_address(call.enqueuer),
            ],
            data,
        )
    }

    fn canonical_event(
        source: L1SourcePositionV1,
        encoded: (Address, Vec<B256>, Vec<u8>),
    ) -> CanonicalL1EventV1 {
        CanonicalL1EventV1 {
            source,
            address: encoded.0,
            topics: encoded.1,
            data: encoded.2,
            receipt_success: true,
        }
    }

    struct OriginFixture {
        context: L1OriginDerivationContextV1,
        events: Vec<CanonicalL1EventV1>,
        deposit: DepositMessageV1,
        forced: ForcedCallV2,
    }

    fn origin_fixture() -> OriginFixture {
        let l1_chain_id = 11_155_111;
        let l2_chain_id = 420_420;
        let settlement = address(0x41);
        let l2_bridge = address(0x42);
        let block_hash = hash(0x43);
        let deposit = DepositMessageV1 {
            source_chain_id: U256::from(l1_chain_id),
            destination_chain_id: U256::from(l2_chain_id),
            l1_bridge: settlement,
            l2_bridge,
            nonce: U256::from(5),
            l1_token: Address::ZERO,
            l2_token: Address::ZERO,
            from: address(0x44),
            to: address(0x45),
            amount: U256::from(1_000_000u64),
        };
        let forced = ForcedCallV2 {
            l1_chain_id: U256::from(l1_chain_id),
            l2_chain_id: U256::from(l2_chain_id),
            settlement_contract: settlement,
            queue_index: U256::from(7),
            enqueuer: address(0x46),
            target: address(0x47),
            gas_limit: 300_000,
            data_hash: keccak256(b"forced-v2"),
        };
        let deposit_source = L1SourcePositionV1 {
            block_number: 100,
            transaction_index: 2,
            log_index: 3,
            block_hash,
            transaction_hash: hash(0x48),
        };
        let forced_source = L1SourcePositionV1 {
            block_number: 100,
            transaction_index: 4,
            log_index: 5,
            block_hash,
            transaction_hash: hash(0x49),
        };
        OriginFixture {
            context: L1OriginDerivationContextV1 {
                l1_chain_id,
                l2_chain_id,
                settlement_contract: settlement,
                l2_bridge,
                canonical_blocks: vec![
                    CanonicalL1BlockV1 {
                        number: 99,
                        hash: hash(0x40),
                    },
                    CanonicalL1BlockV1 {
                        number: 100,
                        hash: block_hash,
                    },
                ],
                previous_deposit_source: None,
                forced_queue_start: 7,
            },
            events: vec![
                canonical_event(deposit_source, deposit_event(&deposit)),
                canonical_event(forced_source, forced_event(&forced, b"forced-v2")),
            ],
            deposit,
            forced,
        }
    }

    fn sidecar(compressed: &[u8]) -> (BlobSidecarV1, B256) {
        assert!(compressed.len() + 1 < PAYLOAD_BYTES_PER_BLOB);
        let mut blob = Box::new([0u8; BLOB_BYTES]);
        for (position, byte) in compressed
            .iter()
            .copied()
            .chain(std::iter::once(0x80))
            .enumerate()
        {
            let field = position / PAYLOAD_BYTES_PER_FIELD_ELEMENT;
            let within = position % PAYLOAD_BYTES_PER_FIELD_ELEMENT;
            blob[field * 32 + 1 + within] = byte;
        }
        let commitment = [0x33; 48];
        let mut digest = Sha256::digest(commitment);
        digest[0] = 1;
        let versioned_hash = B256::from_slice(&digest);
        (
            BlobSidecarV1 {
                blob,
                commitment,
                proof: [0x44; 48],
            },
            versioned_hash,
        )
    }

    fn fixture() -> Fixture {
        let l1_chain_id = 11_155_111u64;
        let l2_chain_id = 420_420u64;
        let settlement = address(0x11);
        let l2_bridge = address(0x12);
        let parent_l1 = hash(0x10);
        let deposit_transaction = legacy_transaction(1);
        let forced_transaction = legacy_transaction(2);
        let deposit_message = DepositMessageV1 {
            source_chain_id: U256::from(l1_chain_id),
            destination_chain_id: U256::from(l2_chain_id),
            l1_bridge: settlement,
            l2_bridge,
            nonce: U256::from(3),
            l1_token: Address::ZERO,
            l2_token: Address::ZERO,
            from: address(0x13),
            to: address(0x14),
            amount: U256::from(1_000_000u64),
        };
        let forced_data = vec![0xde, 0xad, 0xbe, 0xef];
        let forced_call = ForcedCallV2 {
            l1_chain_id: U256::from(l1_chain_id),
            l2_chain_id: U256::from(l2_chain_id),
            settlement_contract: settlement,
            queue_index: U256::from(7),
            enqueuer: address(0x15),
            target: address(0x16),
            gas_limit: 300_000,
            data_hash: keccak256(&forced_data),
        };
        // A second finalized deposit remains queued after this fixture's batch.
        // The verifier must accept the canonical prefix that was included while
        // returning an exact cursor for the next batch; it must not require an
        // unbounded L1 backlog to fit into one L2 block.
        let mut queued_deposit_message = deposit_message.clone();
        queued_deposit_message.nonce = U256::from(4);
        queued_deposit_message.to = address(0x18);
        let queued_deposit_transaction = legacy_transaction(3);
        let event_transactions = vec![
            deposit_transaction.clone(),
            forced_transaction.clone(),
            queued_deposit_transaction,
        ];
        let event_receipts = vec![
            receipt(None, &[deposit_event(&deposit_message)]),
            receipt(None, &[forced_event(&forced_call, &forced_data)]),
            receipt(None, &[deposit_event(&queued_deposit_message)]),
        ];
        let header_40 = verify_header(parent_l1, &event_transactions, &event_receipts, 40);
        let body_40 =
            verify_complete_block_body(&header_40, &event_transactions, &event_receipts).unwrap();

        let deposit_source = L1SourcePositionV1 {
            block_number: 40,
            transaction_index: 0,
            log_index: 0,
            block_hash: header_40.hash(),
            transaction_hash: keccak256(&deposit_transaction),
        };
        let deposit_id = deposit_message.hash();
        let deposit_source_hash = DepositSourceV1 {
            l1_chain_id: U256::from(l1_chain_id),
            l1_bridge: settlement,
            l1_block_hash: deposit_source.block_hash,
            l1_transaction_hash: deposit_source.transaction_hash,
            l1_log_index: U256::ZERO,
            deposit_id,
        }
        .hash()
        .unwrap();
        let derived_deposit = L1OriginTransactionV1 {
            source_hash: deposit_source_hash,
            from: system_depositor_v1(),
            to: l2_bridge,
            mint: deposit_message.amount,
            value: deposit_message.amount,
            gas_limit: DEPOSIT_GAS_LIMIT_V1,
            data: deposit_message.process_deposit_calldata().unwrap(),
        }
        .encode()
        .unwrap();

        let forced_source = L1SourcePositionV1 {
            block_number: 40,
            transaction_index: 1,
            // Ethereum JSON-RPC logIndex is block-global. The deposit receipt
            // contributes index 0, so this receipt's first log is index 1.
            log_index: 1,
            block_hash: header_40.hash(),
            transaction_hash: keccak256(&forced_transaction),
        };
        let forced_source_hash = ForcedSourceV1 {
            l1_chain_id: U256::from(l1_chain_id),
            settlement_contract: settlement,
            l1_block_hash: forced_source.block_hash,
            l1_transaction_hash: forced_source.transaction_hash,
            l1_log_index: U256::from(1),
            queue_index: U256::from(7),
            call_hash: forced_call.hash(),
        }
        .hash()
        .unwrap();
        let derived_forced = L1OriginTransactionV1 {
            source_hash: forced_source_hash,
            from: forced_call.enqueuer,
            to: forced_call.target,
            mint: U256::ZERO,
            value: U256::ZERO,
            gas_limit: forced_call.gas_limit,
            data: forced_data.clone(),
        }
        .encode()
        .unwrap();

        let post_state_root = hash(0x35);
        let batch = FaultProofBatchV3 {
            l2_chain_id,
            l1_chain_id,
            settlement_contract: settlement,
            batch_number: 9,
            l2_start_block: 100,
            l2_end_block: 100,
            l1_origin_number: 40,
            l1_origin_hash: header_40.hash(),
            config_version: 2,
            config_hash: hash(0x32),
            forced_queue_start: 7,
            forced_queue_end: 8,
            agreed_parent_block_hash: hash(0x33),
            agreed_pre_state_root: hash(0x34),
            claimed_post_state_root: post_state_root,
            blocks: vec![ExecutionBlockV3 {
                number: 100,
                parent_hash: hash(0x33),
                claimed_block_hash: hash(0x36),
                l1_origin_number: 40,
                l1_origin_hash: header_40.hash(),
                timestamp: 1_700_000_000,
                coinbase: address(0x17),
                gas_limit: 30_000_000,
                claimed_gas_used: 500_000,
                base_fee_per_gas: U256::from(1_000_000_000u64),
                prev_randao: hash(0x37),
                extra_data: b"teqoin-mainnet".to_vec(),
                parent_beacon_block_root: Some(hash(0x38)),
                claimed_transactions_root: hash(0x39),
                claimed_receipts_root: hash(0x3a),
                claimed_logs_bloom_hash: hash(0x3b),
                claimed_post_state_root: post_state_root,
                transactions: vec![
                    CanonicalTransactionV3 {
                        kind: TransactionKindV3::Deposit,
                        encoded: derived_deposit,
                    },
                    CanonicalTransactionV3 {
                        kind: TransactionKindV3::Forced,
                        encoded: derived_forced,
                    },
                ],
                deposits: vec![DepositRecordV1 {
                    transaction_index: 0,
                    gas_limit: DEPOSIT_GAS_LIMIT_V1,
                    source: deposit_source,
                    message: deposit_message,
                    deposit_id,
                    source_hash: deposit_source_hash,
                }],
                forced_calls: vec![ForcedCallRecordV1 {
                    transaction_index: 1,
                    source: forced_source,
                    queue_index: 7,
                    enqueuer: forced_call.enqueuer,
                    target: forced_call.target,
                    gas_limit: forced_call.gas_limit,
                    data: forced_data,
                    call_hash: forced_call.hash(),
                    source_hash: forced_source_hash,
                    result: ForcedExecutionResultV1 {
                        success: true,
                        gas_used: 250_000,
                        return_data_hash: keccak256(b"forced result"),
                    },
                }],
                withdrawals: Vec::new(),
            }],
        };
        let artifact = encode_fault_proof_batch_v3(&batch).unwrap();
        let compressed = compress_zstd(&artifact, 3).unwrap().data;
        let (sidecar, versioned_hash) = sidecar(&compressed);
        let commitments = artifact_commitments_v3(&batch).unwrap();
        let previous_batch_hash = hash(0x55);
        let header = BatchHeaderV5 {
            l2_chain_id: U256::from(l2_chain_id),
            l1_chain_id: U256::from(l1_chain_id),
            settlement_contract: settlement,
            batch_number: U256::from(batch.batch_number),
            l2_start_block: U256::from(batch.l2_start_block),
            l2_end_block: U256::from(batch.l2_end_block),
            l1_origin_number: U256::from(batch.l1_origin_number),
            l1_origin_hash: batch.l1_origin_hash,
            parent_batch_hash: previous_batch_hash,
            pre_state_root: batch.agreed_pre_state_root,
            post_state_root: batch.claimed_post_state_root,
            l2_end_block_hash: batch.blocks.last().unwrap().claimed_block_hash,
            l2_message_passer_storage_root: keccak256(b"message-passer-storage-root"),
            transactions_root: commitments.transactions_root,
            transaction_count: U256::from(commitments.transaction_count),
            withdrawals_root: commitments.withdrawals_root,
            withdrawal_count: U256::from(commitments.withdrawal_count),
            forced_queue_start: U256::from(batch.forced_queue_start),
            forced_transactions_consumed: U256::from(batch.forced_queue_end),
            forced_transactions_root: commitments.forced_transactions_root,
            forced_transaction_count: U256::from(commitments.forced_transaction_count),
            execution_trace_root: hash(0x56),
            trace_length: U256::from(1_000),
            config_version: U256::from(batch.config_version),
            config_hash: batch.config_hash,
            codec_version: U256::from(FP_CODEC_VERSION_V3),
            compression_version: U256::from(COMPRESSION_VERSION_ZSTD_V1),
            da_mode: U256::from(DA_MODE_BLOB),
            da_commitment: blob_set_commitment_v1(&[versioned_hash]).unwrap(),
            compressed_data_hash: keccak256(&compressed),
            uncompressed_data_hash: keccak256(&artifact),
            compressed_byte_size: U256::from(compressed.len()),
            uncompressed_byte_size: U256::from(artifact.len()),
            da_blob_count: U256::from(1),
        };
        let batch_transaction = blob_transaction(
            settlement,
            &header.submit_blob_calldata().unwrap(),
            versioned_hash,
        );
        let batch_receipt = receipt(Some(3), &[]);
        let batch_transactions = vec![batch_transaction.clone()];
        let batch_receipts = vec![batch_receipt];
        let header_41 = verify_header(header_40.hash(), &batch_transactions, &batch_receipts, 41);
        let body_41 =
            verify_complete_block_body(&header_41, &batch_transactions, &batch_receipts).unwrap();
        let chain = VerifiedHeaderChain::new(
            vec![header_40, header_41.clone()],
            parent_l1,
            header_41.hash(),
        )
        .unwrap();
        let l1 = VerifiedL1DataV1::new(chain, vec![body_40, body_41]).unwrap();
        Fixture {
            l1,
            context: DerivationContextV1 {
                l1_chain_id,
                l2_chain_id,
                settlement_contract: settlement,
                l2_bridge,
                previous_batch_hash,
                previous_deposit_source: None,
                event_scan_start: 40,
                origin_max_transactions_per_block: 2,
                origin_max_gas_per_block: 500_000,
            },
            batch_transaction_hash: keccak256(&batch_transaction),
            sidecars: vec![sidecar],
            expected_batch: batch,
        }
    }

    #[test]
    fn origin_builder_derives_deposit_then_forced_transaction_exactly() {
        let fixture = origin_fixture();
        let derived = derive_l1_origin_transactions_v1(&fixture.context, &fixture.events).unwrap();

        assert_eq!(derived.l1_origin_number, 100);
        assert_eq!(derived.l1_origin_hash, hash(0x43));
        assert_eq!(derived.forced_queue_start, 7);
        assert_eq!(derived.forced_queue_end, 8);
        assert_eq!(derived.total_gas_limit, 500_000);
        assert_eq!(derived.transactions.len(), 2);
        assert_eq!(derived.deposits[0].transaction_index, 0);
        assert_eq!(derived.forced_calls[0].transaction_index, 1);
        assert_eq!(derived.transactions[0].kind, TransactionKindV3::Deposit);
        assert_eq!(derived.transactions[1].kind, TransactionKindV3::Forced);

        let deposit = L1OriginTransactionV1::decode(&derived.transactions[0].encoded).unwrap();
        assert_eq!(deposit.from, system_depositor_v1());
        assert_eq!(deposit.to, fixture.context.l2_bridge);
        assert_eq!(deposit.mint, fixture.deposit.amount);
        assert_eq!(deposit.value, fixture.deposit.amount);
        assert_eq!(deposit.gas_limit, DEPOSIT_GAS_LIMIT_V1);
        assert_eq!(deposit.hash().unwrap(), derived.transaction_hashes[0]);

        let forced = L1OriginTransactionV1::decode(&derived.transactions[1].encoded).unwrap();
        assert_eq!(forced.from, fixture.forced.enqueuer);
        assert_eq!(forced.to, fixture.forced.target);
        assert_eq!(forced.mint, U256::ZERO);
        assert_eq!(forced.value, U256::ZERO);
        assert_eq!(forced.data, b"forced-v2");
        assert_eq!(forced.hash().unwrap(), derived.transaction_hashes[1]);
    }

    #[test]
    fn origin_builder_derives_erc20_deposit_without_native_mint() {
        let mut fixture = origin_fixture();
        fixture.deposit.l1_token = address(0x51);
        fixture.deposit.l2_token = address(0x52);
        fixture.events[0] = canonical_event(
            fixture.events[0].source.clone(),
            deposit_event(&fixture.deposit),
        );

        let derived = derive_l1_origin_transactions_v1(&fixture.context, &fixture.events).unwrap();
        let transaction = L1OriginTransactionV1::decode(&derived.transactions[0].encoded).unwrap();
        assert_eq!(transaction.mint, U256::ZERO);
        assert_eq!(transaction.value, U256::ZERO);
        assert_eq!(derived.deposits[0].message, fixture.deposit);
    }

    #[test]
    fn origin_builder_filters_only_deposits_at_or_before_persisted_cursor() {
        let mut fixture = origin_fixture();
        fixture.context.previous_deposit_source = Some(fixture.events[0].source.clone());
        let derived = derive_l1_origin_transactions_v1(&fixture.context, &fixture.events).unwrap();
        assert!(derived.deposits.is_empty());
        assert_eq!(derived.transactions.len(), 1);
        assert_eq!(derived.transactions[0].kind, TransactionKindV3::Forced);
        assert_eq!(derived.forced_calls[0].transaction_index, 0);
        assert_eq!(
            derived.last_deposit_source,
            fixture.context.previous_deposit_source
        );
    }

    #[test]
    fn origin_builder_rejects_noncanonical_block_or_event_order() {
        let mut block_gap = origin_fixture();
        block_gap.context.canonical_blocks[1].number = 101;
        assert!(matches!(
            derive_l1_origin_transactions_v1(&block_gap.context, &block_gap.events),
            Err(DerivationError::InvalidEvidence(
                "canonical L1 block range is not contiguous"
            ))
        ));

        let mut reordered = origin_fixture();
        reordered.events.swap(0, 1);
        assert!(matches!(
            derive_l1_origin_transactions_v1(&reordered.context, &reordered.events),
            Err(DerivationError::InvalidEvent(
                "L1 events are not in strict canonical order"
            ))
        ));

        let mut stale = origin_fixture();
        stale.events[0].source.block_hash = hash(0xee);
        assert!(matches!(
            derive_l1_origin_transactions_v1(&stale.context, &stale.events),
            Err(DerivationError::InvalidEvent(
                "event is not from a successful canonical settlement receipt"
            ))
        ));
    }

    #[test]
    fn origin_builder_rejects_failed_wrong_contract_and_unknown_events() {
        let mut failed = origin_fixture();
        failed.events[0].receipt_success = false;
        assert!(derive_l1_origin_transactions_v1(&failed.context, &failed.events).is_err());

        let mut wrong_contract = origin_fixture();
        wrong_contract.events[0].address = address(0xee);
        assert!(
            derive_l1_origin_transactions_v1(&wrong_contract.context, &wrong_contract.events)
                .is_err()
        );

        let mut unknown = origin_fixture();
        unknown.events[0].topics[0] = hash(0xee);
        assert!(matches!(
            derive_l1_origin_transactions_v1(&unknown.context, &unknown.events),
            Err(DerivationError::InvalidEvent(
                "unsupported settlement event topic"
            ))
        ));
    }

    #[test]
    fn origin_builder_requires_forced_fifo_from_persisted_head() {
        let mut gap = origin_fixture();
        gap.context.forced_queue_start = 6;
        assert!(matches!(
            derive_l1_origin_transactions_v1(&gap.context, &gap.events),
            Err(DerivationError::InvalidEvent(
                "forced queue is not contiguous from persisted head"
            ))
        ));

        let mut already_consumed = origin_fixture();
        already_consumed.context.forced_queue_start = 8;
        let derived =
            derive_l1_origin_transactions_v1(&already_consumed.context, &already_consumed.events)
                .unwrap();
        assert!(derived.forced_calls.is_empty());
        assert_eq!(derived.forced_queue_end, 8);
    }

    #[test]
    fn origin_builder_accepts_an_empty_finalized_range_without_advancing_cursors() {
        let fixture = origin_fixture();
        let derived = derive_l1_origin_transactions_v1(&fixture.context, &[]).unwrap();
        assert!(derived.transactions.is_empty());
        assert!(derived.transaction_hashes.is_empty());
        assert_eq!(derived.forced_queue_start, derived.forced_queue_end);
        assert_eq!(derived.total_gas_limit, 0);
    }

    #[test]
    fn l1_first_verifier_uses_block_global_log_index() {
        let fixture = fixture();
        assert_eq!(
            fixture.expected_batch.blocks[0].deposits[0]
                .source
                .log_index,
            0
        );
        assert_eq!(
            fixture.expected_batch.blocks[0].forced_calls[0]
                .source
                .log_index,
            1
        );
        verify_blob_batch_v1(
            &fixture.l1,
            &fixture.context,
            fixture.batch_transaction_hash,
            &fixture.sidecars,
            &AcceptKzg,
        )
        .unwrap();
    }

    #[test]
    fn l1_first_blob_derivation_accepts_complete_authenticated_fixture() {
        let fixture = fixture();
        let verified = verify_blob_batch_v1(
            &fixture.l1,
            &fixture.context,
            fixture.batch_transaction_hash,
            &fixture.sidecars,
            &AcceptKzg,
        )
        .unwrap();
        assert_eq!(verified.batch, fixture.expected_batch);
        assert_eq!(verified.header.da_mode, U256::from(DA_MODE_BLOB));
        assert_eq!(
            verified.last_included_deposit_source,
            Some(fixture.expected_batch.blocks[0].deposits[0].source.clone())
        );
        assert_eq!(
            keccak256(&verified.compressed_payload),
            verified.header.compressed_data_hash
        );
    }

    #[test]
    fn origin_selection_reserves_forced_capacity_then_takes_deposit_fifo() {
        let fixture = fixture();
        let first_deposit = fixture.expected_batch.blocks[0].deposits[0].clone();
        let mut second_deposit = first_deposit.clone();
        second_deposit.source.transaction_index += 2;
        let forced = fixture.expected_batch.blocks[0].forced_calls[0].clone();
        let selection = select_origin_prefix_v1(
            &[first_deposit, second_deposit],
            &[forced],
            40,
            true,
            2,
            500_000,
        )
        .unwrap();
        assert_eq!(selection.forced_count, 1);
        assert_eq!(selection.deposit_count, 1);
        assert_eq!(selection.gas_limit, 500_000);
        assert!(selection.available_deposit_backlog);
        assert!(!selection.available_forced_backlog);
    }

    #[test]
    fn origin_selection_defers_forced_calls_outside_first_batch_block() {
        let fixture = fixture();
        let deposit = fixture.expected_batch.blocks[0].deposits[0].clone();
        let forced = fixture.expected_batch.blocks[0].forced_calls[0].clone();
        let selection =
            select_origin_prefix_v1(&[deposit], &[forced], 40, false, 2, 500_000).unwrap();
        assert_eq!(selection.forced_count, 0);
        assert_eq!(selection.deposit_count, 1);
        assert!(!selection.available_forced_backlog);
    }

    #[test]
    fn origin_selection_does_not_select_events_after_block_origin() {
        let fixture = fixture();
        let mut deposit = fixture.expected_batch.blocks[0].deposits[0].clone();
        deposit.source.block_number = 41;
        let mut forced = fixture.expected_batch.blocks[0].forced_calls[0].clone();
        forced.source.block_number = 41;
        let selection =
            select_origin_prefix_v1(&[deposit], &[forced], 40, true, 2, 500_000).unwrap();
        assert_eq!(selection.deposit_count, 0);
        assert_eq!(selection.forced_count, 0);
        assert_eq!(selection.gas_limit, 0);
    }

    #[test]
    fn origin_selection_fails_when_first_eligible_item_cannot_fit() {
        let fixture = fixture();
        let mut forced = fixture.expected_batch.blocks[0].forced_calls[0].clone();
        forced.gas_limit = 500_001;
        assert!(matches!(
            select_origin_prefix_v1(&[], &[forced], 40, true, 2, 500_000),
            Err(DerivationError::EventMismatch(
                "first eligible forced call cannot fit origin bounds"
            ))
        ));

        let mut deposit = fixture.expected_batch.blocks[0].deposits[0].clone();
        deposit.gas_limit = 500_001;
        assert!(matches!(
            select_origin_prefix_v1(&[deposit], &[], 40, false, 2, 500_000),
            Err(DerivationError::EventMismatch(
                "first eligible deposit cannot fit origin bounds"
            ))
        ));
    }

    #[test]
    fn origin_selection_is_deterministic_across_a_multi_block_backlog() {
        let fixture = fixture();
        let deposit = fixture.expected_batch.blocks[0].deposits[0].clone();
        let forced = fixture.expected_batch.blocks[0].forced_calls[0].clone();

        let mut deposits = Vec::new();
        for offset in 0..5u32 {
            let mut candidate = deposit.clone();
            candidate.source.transaction_index += offset;
            candidate.source.log_index += offset;
            candidate.gas_limit = 200_000;
            deposits.push(candidate);
        }
        let mut forced_calls = Vec::new();
        for offset in 0..3u64 {
            let mut candidate = forced.clone();
            candidate.queue_index += offset;
            candidate.source.transaction_index += u32::try_from(offset).unwrap();
            candidate.source.log_index += u32::try_from(offset).unwrap();
            candidate.gas_limit = 300_000;
            forced_calls.push(candidate);
        }

        // Only the first block of a batch may consume forced calls. Capacity is
        // reserved for them before deposits, while Codec V3 still places any
        // selected deposits before selected forced transactions on the wire.
        let first =
            select_origin_prefix_v1(&deposits, &forced_calls, 40, true, 3, 700_000).unwrap();
        assert_eq!((first.deposit_count, first.forced_count), (0, 2));
        assert_eq!(first.gas_limit, 600_000);
        assert!(first.available_deposit_backlog);
        assert!(first.available_forced_backlog);

        // Forced capacity left over from the first block is deliberately not
        // moved into later blocks of the same batch. Deposits continue FIFO.
        let second =
            select_origin_prefix_v1(&deposits, &forced_calls[2..], 40, false, 3, 700_000).unwrap();
        assert_eq!((second.deposit_count, second.forced_count), (3, 0));
        assert_eq!(second.gas_limit, 600_000);
        assert!(second.available_deposit_backlog);
        assert!(!second.available_forced_backlog);

        let third =
            select_origin_prefix_v1(&deposits[3..], &forced_calls[2..], 40, false, 3, 700_000)
                .unwrap();
        assert_eq!((third.deposit_count, third.forced_count), (2, 0));
        assert_eq!(third.gas_limit, 400_000);
        assert!(!third.available_deposit_backlog);
        assert!(!third.available_forced_backlog);
    }

    #[test]
    fn origin_selection_backlog_signal_freezes_user_transaction_suppression_boundary() {
        let fixture = fixture();
        let mut deposits = vec![fixture.expected_batch.blocks[0].deposits[0].clone(); 2];
        deposits[1].source.transaction_index += 1;
        deposits[1].source.log_index += 1;
        for deposit in &mut deposits {
            deposit.gas_limit = 200_000;
        }

        let bounded = select_origin_prefix_v1(&deposits, &[], 40, false, 1, 500_000).unwrap();
        assert_eq!(bounded.deposit_count, 1);
        assert!(bounded.available_deposit_backlog);

        let drained = select_origin_prefix_v1(&deposits[1..], &[], 40, false, 1, 500_000).unwrap();
        assert_eq!(drained.deposit_count, 1);
        assert!(!drained.available_deposit_backlog);
    }

    #[test]
    fn header_v5_binds_terminal_block_and_message_passer_claims() {
        let fixture = fixture();
        let submission = fixture
            .l1
            .transaction_by_hash(fixture.batch_transaction_hash)
            .unwrap();
        let blob_transaction = decode_blob_transaction(submission.transaction()).unwrap();
        let mut header = decode_submit_batch_blob_calldata_v5(&blob_transaction.input).unwrap();

        header.l2_end_block_hash = hash(0xee);
        assert!(matches!(
            verify_header_against_artifact(&header, &fixture.expected_batch),
            Err(DerivationError::HeaderMismatch(
                "header fields or derived roots differ"
            ))
        ));

        header.l2_end_block_hash = fixture
            .expected_batch
            .blocks
            .last()
            .unwrap()
            .claimed_block_hash;
        header.l2_message_passer_storage_root = B256::ZERO;
        assert_eq!(
            header.validate_shape(),
            Err(CommitmentError::MissingBatchCommitment)
        );
    }

    #[test]
    fn l1_first_derivation_rejects_missing_batch_transaction() {
        let fixture = fixture();
        assert!(matches!(
            verify_blob_batch_v1(
                &fixture.l1,
                &fixture.context,
                hash(0xee),
                &fixture.sidecars,
                &AcceptKzg,
            ),
            Err(DerivationError::BatchTransactionNotFound)
        ));
    }

    #[test]
    fn blob_verifier_rejects_bad_kzg_proof_and_padding() {
        let mut invalid_kzg_fixture = fixture();
        invalid_kzg_fixture.sidecars[0].proof[0] ^= 1;
        assert!(matches!(
            verify_blob_batch_v1(
                &invalid_kzg_fixture.l1,
                &invalid_kzg_fixture.context,
                invalid_kzg_fixture.batch_transaction_hash,
                &invalid_kzg_fixture.sidecars,
                &AcceptKzg,
            ),
            Err(DerivationError::KzgProofFailed(0))
        ));

        let mut padding_fixture = fixture();
        let submission = padding_fixture
            .l1
            .transaction_by_hash(padding_fixture.batch_transaction_hash)
            .unwrap();
        let blob_transaction = decode_blob_transaction(submission.transaction()).unwrap();
        let header = decode_submit_batch_blob_calldata_v5(&blob_transaction.input).unwrap();
        let size = header.compressed_byte_size.to::<usize>();
        let position = (size / PAYLOAD_BYTES_PER_FIELD_ELEMENT) * 32
            + 1
            + size % PAYLOAD_BYTES_PER_FIELD_ELEMENT;
        padding_fixture.sidecars[0].blob[position] = 0;
        assert!(matches!(
            verify_blob_batch_v1(
                &padding_fixture.l1,
                &padding_fixture.context,
                padding_fixture.batch_transaction_hash,
                &padding_fixture.sidecars,
                &AcceptKzg,
            ),
            Err(DerivationError::InvalidBlob(
                "non-canonical Viem blob padding"
            ))
        ));
    }

    #[test]
    fn derivation_context_must_cover_the_verified_event_scan() {
        let mut fixture = fixture();
        fixture.context.event_scan_start = 39;
        assert!(matches!(
            verify_blob_batch_v1(
                &fixture.l1,
                &fixture.context,
                fixture.batch_transaction_hash,
                &fixture.sidecars,
                &AcceptKzg,
            ),
            Err(DerivationError::InvalidEvidence(
                "event scan does not start at context boundary"
            ))
        ));
    }

    #[test]
    fn deposit_cursor_cannot_hide_an_artifact_deposit() {
        let mut fixture = fixture();
        fixture.context.previous_deposit_source =
            Some(fixture.expected_batch.blocks[0].deposits[0].source.clone());
        assert!(matches!(
            verify_blob_batch_v1(
                &fixture.l1,
                &fixture.context,
                fixture.batch_transaction_hash,
                &fixture.sidecars,
                &AcceptKzg,
            ),
            Err(DerivationError::EventMismatch("deposit record differs"))
        ));
    }

    #[test]
    fn wrong_l2_bridge_or_parent_batch_fails_closed() {
        let mut wrong_bridge = fixture();
        wrong_bridge.context.l2_bridge = address(0xee);
        assert!(matches!(
            verify_blob_batch_v1(
                &wrong_bridge.l1,
                &wrong_bridge.context,
                wrong_bridge.batch_transaction_hash,
                &wrong_bridge.sidecars,
                &AcceptKzg,
            ),
            Err(DerivationError::InvalidEvent(
                "deposit format or identity mismatch"
            ))
        ));

        let mut wrong_parent = fixture();
        wrong_parent.context.previous_batch_hash = hash(0xee);
        assert!(matches!(
            verify_blob_batch_v1(
                &wrong_parent.l1,
                &wrong_parent.context,
                wrong_parent.batch_transaction_hash,
                &wrong_parent.sidecars,
                &AcceptKzg,
            ),
            Err(DerivationError::InvalidBatchTransaction(
                "header topology or version mismatch"
            ))
        ));
    }

    #[test]
    fn blob_commitment_is_bound_to_sidecar_commitment() {
        let mut fixture = fixture();
        fixture.sidecars[0].commitment[0] ^= 1;
        assert!(matches!(
            verify_blob_batch_v1(
                &fixture.l1,
                &fixture.context,
                fixture.batch_transaction_hash,
                &fixture.sidecars,
                &AcceptKzg,
            ),
            Err(DerivationError::InvalidBlob(
                "commitment/versioned-hash mismatch"
            ))
        ));
    }

    #[test]
    fn source_cursor_order_is_lexicographic_and_strict() {
        let source = L1SourcePositionV1 {
            block_number: 10,
            transaction_index: 2,
            log_index: 1,
            block_hash: hash(1),
            transaction_hash: hash(2),
        };
        assert!(!source_after_cursor(&source, Some(&source)));
        let mut later = source.clone();
        later.log_index += 1;
        assert!(source_after_cursor(&later, Some(&source)));
    }

    #[test]
    fn event_topics_are_domain_distinct() {
        assert_ne!(deposit_event_topic(), forced_event_topic());
        assert_ne!(deposit_event_topic(), B256::ZERO);
        assert_ne!(forced_event_topic(), B256::ZERO);
        let withdrawal = WithdrawalMessageV3 {
            source_chain_id: U256::from(1),
            destination_chain_id: U256::from(2),
            l2_message_passer: address(1),
            l2_sender: address(2),
            l1_bridge: address(3),
            nonce: U256::ZERO,
            token: Address::ZERO,
            from: address(4),
            to: address(5),
            amount: U256::from(1),
        };
        assert_ne!(deposit_event_topic(), withdrawal.hash());
    }

    #[test]
    fn ethereum_ckzg_verifier_accepts_a_real_blob_proof() {
        let blob = Blob::new([0u8; BLOB_BYTES]);
        let settings = ethereum_kzg_settings(0);
        let commitment = settings.blob_to_kzg_commitment(&blob).unwrap().to_bytes();
        let proof = settings
            .compute_blob_kzg_proof(&blob, &commitment)
            .unwrap()
            .to_bytes();

        assert_eq!(
            EthereumCkzgVerifier.verify_blob_kzg_proof(
                &blob.into_inner(),
                &commitment.into_inner(),
                &proof.into_inner(),
            ),
            Ok(true)
        );
    }
}
