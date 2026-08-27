use alloy_primitives::{Address, B256, U256};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use teqoin_merkle::MerkleTree;

mod origin;
mod settlement;
mod system_config;
mod v3;

// Keep the Rust surface aligned with the functions exported through N-API.
// Besides making the host boundary explicit, this lets clippy reason about
// these entry points as public API instead of reporting false dead-code
// warnings in the standalone Rust test harness.
pub use origin::derive_l1_origin_transactions_v1_json;
pub use settlement::{
    build_batch_header_v5_blob_json, build_execution_trace_v1,
    decode_batch_header_v5_blob_calldata, JsExecutionTraceV1,
};
pub use system_config::verify_system_config_v4_proof_json;
pub use v3::{
    assess_fault_proof_batch_v3_capacity_json, decode_fault_proof_batch_v3_summary,
    encode_fault_proof_batch_v3_json, validate_fault_proof_batch_v3,
    JsEncodeFaultProofBatchV3Result, JsFaultProofBatchV3Capacity, JsFaultProofBatchV3Summary,
    JsFaultProofBatchV3Validation,
};

#[napi(object)]
pub struct JsWithdrawal {
    pub withdrawal_id: String,
    pub token_address: String,
    pub recipient: String,
    /// Decimal string — supports full uint256 range
    pub amount: String,
}

#[napi(object)]
pub struct JsMerkleProof {
    pub leaf_hash: String,
    /// Array of hex proof hashes — pass to ethers AbiCoder.encode(['bytes32[]'], [proof])
    pub proof: Vec<String>,
    /// Raw concatenated bytes32 values (NOT ABI-encoded).
    /// WARNING: Do NOT pass this directly to L1 contracts.
    /// Use the `proof` array with ethers AbiCoder instead:
    ///   ethers.AbiCoder.defaultAbiCoder().encode(['bytes32[]'], [proofResult.proof])
    pub proof_raw: Buffer,
}

#[napi(object)]
pub struct JsBatchMerkleResult {
    pub root: String,
    pub leaf_count: u32,
    pub proofs: Vec<JsMerkleProof>,
}

#[napi(object)]
pub struct JsCompressionResult {
    pub data: Buffer,
    pub algorithm: String,
    pub raw_size: u32,
    pub compressed_size: u32,
    pub ratio: f64,
}

// ═══ PARSING HELPERS ═══

fn parse_b256(s: &str) -> Result<B256> {
    let clean = s.strip_prefix("0x").unwrap_or(s);
    let bytes =
        hex::decode(clean).map_err(|e| Error::from_reason(format!("Bad hex B256: {}", e)))?;
    if bytes.len() != 32 {
        return Err(Error::from_reason(format!(
            "Expected 32 bytes, got {}",
            bytes.len()
        )));
    }
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&bytes);
    Ok(B256::from(arr))
}

fn parse_address(s: &str) -> Result<Address> {
    let clean = s.strip_prefix("0x").unwrap_or(s);
    let bytes =
        hex::decode(clean).map_err(|e| Error::from_reason(format!("Bad hex address: {}", e)))?;
    if bytes.len() != 20 {
        return Err(Error::from_reason(format!(
            "Expected 20 bytes, got {}",
            bytes.len()
        )));
    }
    let mut arr = [0u8; 20];
    arr.copy_from_slice(&bytes);
    Ok(Address::from(arr))
}

/// Parse U256 from decimal string — supports full uint256 range (not limited to u128)
fn parse_u256(s: &str) -> Result<U256> {
    // Try hex first
    if s.starts_with("0x") || s.starts_with("0X") {
        return U256::from_str_radix(&s[2..], 16)
            .map_err(|e| Error::from_reason(format!("Cannot parse hex U256 '{}': {}", s, e)));
    }
    // Decimal — use alloy's built-in parser which handles full 256-bit range
    s.parse::<U256>()
        .map_err(|e| Error::from_reason(format!("Cannot parse U256 '{}': {}", s, e)))
}

fn non_negative_i64_to_u64(value: i64, field: &str) -> Result<u64> {
    u64::try_from(value).map_err(|_| {
        Error::from_reason(format!(
            "{} must be non-negative and fit in uint64, got {}",
            field, value
        ))
    })
}

fn convert_withdrawal(w: &JsWithdrawal) -> Result<teqoin_types::WithdrawalLeaf> {
    Ok(teqoin_types::WithdrawalLeaf {
        withdrawal_id: parse_b256(&w.withdrawal_id)?,
        token_address: parse_address(&w.token_address)?,
        recipient: parse_address(&w.recipient)?,
        amount: parse_u256(&w.amount)?,
    })
}

// ═══ MERKLE FUNCTIONS ═══

/// Build Merkle tree and return root + all proofs in one call.
/// 10-100x faster than JS MerkleTree for large withdrawal sets.
///
/// IMPORTANT: The `proof` field in each JsMerkleProof is an array of hex strings.
/// Pass it to Solidity via: ethers.AbiCoder.defaultAbiCoder().encode(['bytes32[]'], [result.proofs[i].proof])
#[napi]
pub fn build_tree_with_all_proofs(withdrawals: Vec<JsWithdrawal>) -> Result<JsBatchMerkleResult> {
    let leaves: Vec<teqoin_types::WithdrawalLeaf> = withdrawals
        .iter()
        .map(convert_withdrawal)
        .collect::<Result<Vec<_>>>()?;
    let tree =
        MerkleTree::from_withdrawals(&leaves).map_err(|e| Error::from_reason(e.to_string()))?;
    let root = tree.root_hex();
    let proofs: Vec<JsMerkleProof> = (0..leaves.len())
        .map(|i| {
            let proof = tree
                .proof(i)
                .map_err(|e| Error::from_reason(e.to_string()))?;
            let leaf_hash = tree.leaves()[i];
            let proof_hex: Vec<String> = proof
                .iter()
                .map(|h| format!("0x{}", hex::encode(h)))
                .collect();
            let mut raw = Vec::with_capacity(proof.len() * 32);
            for h in &proof {
                raw.extend_from_slice(h.as_slice());
            }
            Ok(JsMerkleProof {
                leaf_hash: format!("0x{}", hex::encode(leaf_hash)),
                proof: proof_hex,
                proof_raw: Buffer::from(raw),
            })
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(JsBatchMerkleResult {
        root,
        leaf_count: leaves.len() as u32,
        proofs,
    })
}

/// Returns the Merkle root for a batch with zero withdrawals.
/// Matches what the sequencer uses: keccak256("") or a predefined constant.
#[napi]
pub fn empty_withdrawals_root() -> String {
    // keccak256 of empty bytes — same as ethers.keccak256("0x")
    let hash = teqoin_merkle::keccak256(&[]);
    format!("0x{}", hex::encode(hash))
}

// ═══ COMPRESSION FUNCTIONS ═══

#[napi]
pub fn compress_brotli(data: Buffer) -> Result<JsCompressionResult> {
    let r = teqoin_compression::compress_brotli(&data, 6)
        .map_err(|e| Error::from_reason(e.to_string()))?;
    Ok(JsCompressionResult {
        data: Buffer::from(r.data),
        algorithm: r.algorithm,
        raw_size: r.raw_size as u32,
        compressed_size: r.compressed_size as u32,
        ratio: r.ratio,
    })
}

#[napi]
pub fn compress_zstd(data: Buffer) -> Result<JsCompressionResult> {
    let r = teqoin_compression::compress_zstd(&data, 3)
        .map_err(|e| Error::from_reason(e.to_string()))?;
    Ok(JsCompressionResult {
        data: Buffer::from(r.data),
        algorithm: r.algorithm,
        raw_size: r.raw_size as u32,
        compressed_size: r.compressed_size as u32,
        ratio: r.ratio,
    })
}

#[napi]
pub fn compress_best(data: Buffer) -> Result<JsCompressionResult> {
    let r =
        teqoin_compression::compress_best(&data).map_err(|e| Error::from_reason(e.to_string()))?;
    Ok(JsCompressionResult {
        data: Buffer::from(r.data),
        algorithm: r.algorithm,
        raw_size: r.raw_size as u32,
        compressed_size: r.compressed_size as u32,
        ratio: r.ratio,
    })
}

/// Decompress Brotli data
#[napi]
pub fn decompress_brotli(data: Buffer) -> Result<Buffer> {
    let r = teqoin_compression::decompress_brotli(&data)
        .map_err(|e| Error::from_reason(e.to_string()))?;
    Ok(Buffer::from(r))
}

/// Decompress zstd data
#[napi]
pub fn decompress_zstd(data: Buffer) -> Result<Buffer> {
    let r = teqoin_compression::decompress_zstd(&data)
        .map_err(|e| Error::from_reason(e.to_string()))?;
    Ok(Buffer::from(r))
}

// ═══ HASHING ═══

#[napi]
pub fn keccak256(data: Buffer) -> String {
    let hash = teqoin_merkle::keccak256(&data);
    format!("0x{}", hex::encode(hash))
}

// ═══ CRYPTO ═══

/// Recover signer address from message hash + signature.
/// Signature must be 65 bytes: r (32) + s (32) + v (1)
#[napi]
pub fn ecrecover(msg_hash: String, signature: Buffer) -> Result<String> {
    let hash = parse_b256(&msg_hash)?;
    if signature.len() != 65 {
        return Err(Error::from_reason(format!(
            "Signature must be 65 bytes, got {}",
            signature.len()
        )));
    }
    let mut sig = [0u8; 65];
    sig.copy_from_slice(&signature);
    let addr =
        teqoin_crypto::ecrecover(&hash, &sig).map_err(|e| Error::from_reason(e.to_string()))?;
    Ok(format!("0x{}", hex::encode(addr)))
}

// ═══ BATCH CODEC FUNCTIONS ═══

#[napi(object)]
pub struct JsBatchHeader {
    pub batch_number: i64,
    pub l2_start_block: i64,
    pub l2_end_block: i64,
    pub timestamp: i64,
    pub pre_state_root: String,
    pub post_state_root: String,
    pub transactions_root: Option<String>,
    pub withdrawals_root: String,
}

#[napi(object)]
pub struct JsEncodeBatchResult {
    pub data: Buffer,
    pub hash: String,
    pub size: u32,
    pub tx_count: u32,
    pub withdrawal_count: u32,
}

#[napi(object)]
pub struct JsValidationResult {
    pub valid: bool,
    pub errors: Vec<String>,
}

/// Encode a batch into deterministic binary format for L1 submission.
/// Transactions and withdrawals are passed as separate arrays.
#[napi]
pub fn encode_batch(
    header: JsBatchHeader,
    transactions: Vec<Buffer>,
    withdrawals: Vec<JsWithdrawal>,
) -> Result<JsEncodeBatchResult> {
    let wds: Vec<teqoin_batch_codec::WithdrawalData> = withdrawals
        .iter()
        .map(|w| {
            Ok(teqoin_batch_codec::WithdrawalData {
                withdrawal_id: parse_b256(&w.withdrawal_id)?,
                token_address: parse_address(&w.token_address)?,
                recipient: parse_address(&w.recipient)?,
                amount: parse_u256(&w.amount)?,
            })
        })
        .collect::<Result<Vec<_>>>()?;

    let txs: Vec<Vec<u8>> = transactions.iter().map(|t| t.to_vec()).collect();
    let transactions_root = teqoin_batch_codec::compute_transactions_root(&txs);

    if let Some(expected_transactions_root) = header.transactions_root.as_deref() {
        let expected = parse_b256(expected_transactions_root)?;
        if expected != transactions_root {
            return Err(Error::from_reason(format!(
                "transactionsRoot mismatch: header=0x{} computed=0x{}",
                hex::encode(expected),
                hex::encode(transactions_root)
            )));
        }
    }

    // Compute withdrawals root
    let withdrawals_root = if wds.is_empty() {
        teqoin_merkle::keccak256(&[])
    } else {
        let leaves: Vec<_> = wds.iter().map(|w| w.to_leaf()).collect();
        teqoin_merkle::MerkleTree::from_withdrawals(&leaves)
            .map_err(|e| Error::from_reason(e.to_string()))?
            .root()
    };

    let expected_withdrawals_root = parse_b256(&header.withdrawals_root)?;
    if expected_withdrawals_root != withdrawals_root {
        return Err(Error::from_reason(format!(
            "withdrawalsRoot mismatch: header=0x{} computed=0x{}",
            hex::encode(expected_withdrawals_root),
            hex::encode(withdrawals_root)
        )));
    }

    let batch = teqoin_batch_codec::Batch {
        version: teqoin_batch_codec::BATCH_VERSION,
        batch_number: non_negative_i64_to_u64(header.batch_number, "batchNumber")?,
        l2_start_block: non_negative_i64_to_u64(header.l2_start_block, "l2StartBlock")?,
        l2_end_block: non_negative_i64_to_u64(header.l2_end_block, "l2EndBlock")?,
        timestamp: non_negative_i64_to_u64(header.timestamp, "timestamp")?,
        pre_state_root: parse_b256(&header.pre_state_root)?,
        post_state_root: parse_b256(&header.post_state_root)?,
        transactions_root,
        withdrawals_root,
        transactions: txs,
        withdrawals: wds,
    };

    let encoded = teqoin_batch_codec::encode::encode_batch(&batch)
        .map_err(|e| Error::from_reason(e.to_string()))?;

    let hash = teqoin_batch_codec::hash_batch(&encoded);
    let size = encoded.len() as u32;
    let tx_count = batch.transactions.len() as u32;
    let withdrawal_count = batch.withdrawals.len() as u32;

    Ok(JsEncodeBatchResult {
        data: Buffer::from(encoded),
        hash: format!("0x{}", hex::encode(hash)),
        size,
        tx_count,
        withdrawal_count,
    })
}

/// Validate an encoded batch for correctness
#[napi]
pub fn validate_batch(data: Buffer) -> Result<JsValidationResult> {
    let batch = teqoin_batch_codec::decode::decode_batch(&data)
        .map_err(|e| Error::from_reason(e.to_string()))?;
    let result = teqoin_batch_codec::validate::validate_batch(&batch);
    Ok(JsValidationResult {
        valid: result.valid,
        errors: result.errors,
    })
}

#[napi(object)]
pub struct JsDecodedBatchSummary {
    pub version: u32,
    pub batch_number: u32,
    pub l2_start_block: u32,
    pub l2_end_block: u32,
    pub timestamp: u32,
    pub pre_state_root: String,
    pub post_state_root: String,
    pub transactions_root: String,
    pub withdrawals_root: String,
    pub tx_count: u32,
    pub withdrawal_count: u32,
    pub hash: String,
    pub size: u32,
}

/// Decode an encoded batch and return the deterministic header/count summary.
#[napi]
pub fn decode_batch_summary(data: Buffer) -> Result<JsDecodedBatchSummary> {
    let batch = teqoin_batch_codec::decode::decode_batch(&data)
        .map_err(|e| Error::from_reason(e.to_string()))?;
    let encoded_hash = teqoin_batch_codec::hash_batch(&data);
    Ok(JsDecodedBatchSummary {
        version: batch.version as u32,
        batch_number: batch.batch_number as u32,
        l2_start_block: batch.l2_start_block as u32,
        l2_end_block: batch.l2_end_block as u32,
        timestamp: batch.timestamp as u32,
        pre_state_root: format!("0x{}", hex::encode(batch.pre_state_root)),
        post_state_root: format!("0x{}", hex::encode(batch.post_state_root)),
        transactions_root: format!("0x{}", hex::encode(batch.transactions_root)),
        withdrawals_root: format!("0x{}", hex::encode(batch.withdrawals_root)),
        tx_count: batch.transactions.len() as u32,
        withdrawal_count: batch.withdrawals.len() as u32,
        hash: format!("0x{}", hex::encode(encoded_hash)),
        size: data.len() as u32,
    })
}
