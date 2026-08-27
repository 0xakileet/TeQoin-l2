use alloy_primitives::{keccak256, Address, B256, U256};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use serde::{Deserialize, Serialize};
use teqoin_commitments::{
    blob_set_commitment_v1, decode_submit_batch_blob_calldata_v5, BatchHeaderV5,
};
use teqoin_merkle::ExecutionTraceTreeV1;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BatchHeaderV5BlobInput {
    l2_chain_id: String,
    l1_chain_id: String,
    settlement_contract: String,
    batch_number: String,
    l2_start_block: String,
    l2_end_block: String,
    l1_origin_number: String,
    l1_origin_hash: String,
    parent_batch_hash: String,
    pre_state_root: String,
    post_state_root: String,
    l2_end_block_hash: String,
    l2_message_passer_storage_root: String,
    transactions_root: String,
    transaction_count: String,
    withdrawals_root: String,
    withdrawal_count: String,
    forced_queue_start: String,
    forced_transactions_consumed: String,
    forced_transactions_root: String,
    forced_transaction_count: String,
    execution_trace_root: String,
    trace_length: String,
    config_version: String,
    config_hash: String,
    codec_version: String,
    compression_version: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchHeaderV5Json {
    l2_chain_id: String,
    l1_chain_id: String,
    settlement_contract: String,
    batch_number: String,
    l2_start_block: String,
    l2_end_block: String,
    l1_origin_number: String,
    l1_origin_hash: String,
    parent_batch_hash: String,
    pre_state_root: String,
    post_state_root: String,
    l2_end_block_hash: String,
    l2_message_passer_storage_root: String,
    transactions_root: String,
    transaction_count: String,
    withdrawals_root: String,
    withdrawal_count: String,
    forced_queue_start: String,
    forced_transactions_consumed: String,
    forced_transactions_root: String,
    forced_transaction_count: String,
    execution_trace_root: String,
    trace_length: String,
    config_version: String,
    config_hash: String,
    codec_version: String,
    compression_version: String,
    da_mode: String,
    da_commitment: String,
    compressed_data_hash: String,
    uncompressed_data_hash: String,
    compressed_byte_size: String,
    uncompressed_byte_size: String,
    da_blob_count: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchHeaderV5BuildResult {
    header: BatchHeaderV5Json,
    header_hash: String,
    output_root: String,
    submit_calldata: String,
    blob_versioned_hashes: Vec<String>,
}

#[napi(object)]
pub struct JsExecutionTraceV1 {
    pub root: String,
    pub trace_length: i64,
}

/// Build the positional, length-bound ExecutionTrace V1 commitment.
///
/// The caller defines the state sequence. For the testnet hard-fork bridge this
/// is initially the parent pre-state followed by each block post-state. It is a
/// block-transition commitment, not a Cannon/MIPS instruction trace.
#[napi]
pub fn build_execution_trace_v1(state_hashes: Vec<String>) -> Result<JsExecutionTraceV1> {
    let hashes = state_hashes
        .iter()
        .enumerate()
        .map(|(index, value)| parse_b256(value, &format!("stateHashes[{index}]")))
        .collect::<Result<Vec<_>>>()?;
    let tree = ExecutionTraceTreeV1::from_state_hashes(&hashes)
        .map_err(|error| Error::from_reason(error.to_string()))?;
    let trace_length = i64::try_from(tree.trace_length())
        .map_err(|_| Error::from_reason("execution trace length exceeds int64"))?;
    Ok(JsExecutionTraceV1 {
        root: hex_b256(tree.root()),
        trace_length,
    })
}

/// Construct a canonical Blob-DA Batch Header V5 entirely in Rust.
///
/// DA hashes, byte sizes, blob count, and blob-set commitment are derived from
/// the exact Codec V3 bytes and type-3 transaction blob hashes supplied by the
/// caller. They cannot be overridden through JSON.
#[napi]
pub fn build_batch_header_v5_blob_json(
    header_json: String,
    uncompressed_data: Buffer,
    compressed_data: Buffer,
    blob_versioned_hashes: Vec<String>,
) -> Result<String> {
    if uncompressed_data.is_empty() || compressed_data.is_empty() {
        return Err(Error::from_reason(
            "Batch Header V5 Blob DA requires non-empty compressed and uncompressed bytes",
        ));
    }
    let input: BatchHeaderV5BlobInput = serde_json::from_str(&header_json)
        .map_err(|error| Error::from_reason(format!("Invalid Batch Header V5 JSON: {error}")))?;
    let hashes = parse_blob_hashes(&blob_versioned_hashes)?;
    let header = build_header(input, &uncompressed_data, &compressed_data, &hashes)?;
    header
        .validate_shape()
        .map_err(|error| Error::from_reason(error.to_string()))?;
    let calldata = header
        .submit_blob_calldata()
        .map_err(|error| Error::from_reason(error.to_string()))?;
    let decoded = decode_submit_batch_blob_calldata_v5(&calldata)
        .map_err(|error| Error::from_reason(error.to_string()))?;
    if decoded != header {
        return Err(Error::from_reason(
            "Batch Header V5 canonical calldata round-trip mismatch",
        ));
    }
    serialize_result(&header, &calldata, blob_versioned_hashes)
}

/// Decode and validate canonical `submitBatchBlob(BatchHeader)` calldata.
#[napi]
pub fn decode_batch_header_v5_blob_calldata(calldata: Buffer) -> Result<String> {
    let header = decode_submit_batch_blob_calldata_v5(&calldata)
        .map_err(|error| Error::from_reason(error.to_string()))?;
    serialize_result(&header, &calldata, Vec::new())
}

fn build_header(
    input: BatchHeaderV5BlobInput,
    uncompressed_data: &[u8],
    compressed_data: &[u8],
    blob_hashes: &[B256],
) -> Result<BatchHeaderV5> {
    let da_commitment = blob_set_commitment_v1(blob_hashes)
        .map_err(|error| Error::from_reason(error.to_string()))?;
    Ok(BatchHeaderV5 {
        l2_chain_id: parse_u256(&input.l2_chain_id, "l2ChainId")?,
        l1_chain_id: parse_u256(&input.l1_chain_id, "l1ChainId")?,
        settlement_contract: parse_address(&input.settlement_contract, "settlementContract")?,
        batch_number: parse_u256(&input.batch_number, "batchNumber")?,
        l2_start_block: parse_u256(&input.l2_start_block, "l2StartBlock")?,
        l2_end_block: parse_u256(&input.l2_end_block, "l2EndBlock")?,
        l1_origin_number: parse_u256(&input.l1_origin_number, "l1OriginNumber")?,
        l1_origin_hash: parse_b256(&input.l1_origin_hash, "l1OriginHash")?,
        parent_batch_hash: parse_b256(&input.parent_batch_hash, "parentBatchHash")?,
        pre_state_root: parse_b256(&input.pre_state_root, "preStateRoot")?,
        post_state_root: parse_b256(&input.post_state_root, "postStateRoot")?,
        l2_end_block_hash: parse_b256(&input.l2_end_block_hash, "l2EndBlockHash")?,
        l2_message_passer_storage_root: parse_b256(
            &input.l2_message_passer_storage_root,
            "l2MessagePasserStorageRoot",
        )?,
        transactions_root: parse_b256(&input.transactions_root, "transactionsRoot")?,
        transaction_count: parse_u256(&input.transaction_count, "transactionCount")?,
        withdrawals_root: parse_b256(&input.withdrawals_root, "withdrawalsRoot")?,
        withdrawal_count: parse_u256(&input.withdrawal_count, "withdrawalCount")?,
        forced_queue_start: parse_u256(&input.forced_queue_start, "forcedQueueStart")?,
        forced_transactions_consumed: parse_u256(
            &input.forced_transactions_consumed,
            "forcedTransactionsConsumed",
        )?,
        forced_transactions_root: parse_b256(
            &input.forced_transactions_root,
            "forcedTransactionsRoot",
        )?,
        forced_transaction_count: parse_u256(
            &input.forced_transaction_count,
            "forcedTransactionCount",
        )?,
        execution_trace_root: parse_b256(&input.execution_trace_root, "executionTraceRoot")?,
        trace_length: parse_u256(&input.trace_length, "traceLength")?,
        config_version: parse_u256(&input.config_version, "configVersion")?,
        config_hash: parse_b256(&input.config_hash, "configHash")?,
        codec_version: parse_u256(&input.codec_version, "codecVersion")?,
        compression_version: parse_u256(&input.compression_version, "compressionVersion")?,
        da_mode: U256::from(2u8),
        da_commitment,
        compressed_data_hash: keccak256(compressed_data),
        uncompressed_data_hash: keccak256(uncompressed_data),
        compressed_byte_size: U256::from(compressed_data.len()),
        uncompressed_byte_size: U256::from(uncompressed_data.len()),
        da_blob_count: U256::from(blob_hashes.len()),
    })
}

fn serialize_result(
    header: &BatchHeaderV5,
    calldata: &[u8],
    blob_versioned_hashes: Vec<String>,
) -> Result<String> {
    let output = BatchHeaderV5BuildResult {
        header: header_json(header),
        header_hash: hex_b256(header.hash()),
        output_root: hex_b256(
            header
                .output_root()
                .map_err(|error| Error::from_reason(error.to_string()))?,
        ),
        submit_calldata: format!("0x{}", hex::encode(calldata)),
        blob_versioned_hashes: blob_versioned_hashes
            .into_iter()
            .map(|value| value.to_ascii_lowercase())
            .collect(),
    };
    serde_json::to_string(&output).map_err(|error| {
        Error::from_reason(format!("Unable to serialize Batch Header V5: {error}"))
    })
}

fn header_json(header: &BatchHeaderV5) -> BatchHeaderV5Json {
    BatchHeaderV5Json {
        l2_chain_id: header.l2_chain_id.to_string(),
        l1_chain_id: header.l1_chain_id.to_string(),
        settlement_contract: format!("{:#x}", header.settlement_contract),
        batch_number: header.batch_number.to_string(),
        l2_start_block: header.l2_start_block.to_string(),
        l2_end_block: header.l2_end_block.to_string(),
        l1_origin_number: header.l1_origin_number.to_string(),
        l1_origin_hash: hex_b256(header.l1_origin_hash),
        parent_batch_hash: hex_b256(header.parent_batch_hash),
        pre_state_root: hex_b256(header.pre_state_root),
        post_state_root: hex_b256(header.post_state_root),
        l2_end_block_hash: hex_b256(header.l2_end_block_hash),
        l2_message_passer_storage_root: hex_b256(header.l2_message_passer_storage_root),
        transactions_root: hex_b256(header.transactions_root),
        transaction_count: header.transaction_count.to_string(),
        withdrawals_root: hex_b256(header.withdrawals_root),
        withdrawal_count: header.withdrawal_count.to_string(),
        forced_queue_start: header.forced_queue_start.to_string(),
        forced_transactions_consumed: header.forced_transactions_consumed.to_string(),
        forced_transactions_root: hex_b256(header.forced_transactions_root),
        forced_transaction_count: header.forced_transaction_count.to_string(),
        execution_trace_root: hex_b256(header.execution_trace_root),
        trace_length: header.trace_length.to_string(),
        config_version: header.config_version.to_string(),
        config_hash: hex_b256(header.config_hash),
        codec_version: header.codec_version.to_string(),
        compression_version: header.compression_version.to_string(),
        da_mode: header.da_mode.to_string(),
        da_commitment: hex_b256(header.da_commitment),
        compressed_data_hash: hex_b256(header.compressed_data_hash),
        uncompressed_data_hash: hex_b256(header.uncompressed_data_hash),
        compressed_byte_size: header.compressed_byte_size.to_string(),
        uncompressed_byte_size: header.uncompressed_byte_size.to_string(),
        da_blob_count: header.da_blob_count.to_string(),
    }
}

fn parse_blob_hashes(values: &[String]) -> Result<Vec<B256>> {
    if values.is_empty() {
        return Err(Error::from_reason(
            "Blob DA requires at least one versioned hash",
        ));
    }
    values
        .iter()
        .enumerate()
        .map(|(index, value)| {
            let hash = parse_b256(value, &format!("blobVersionedHashes[{index}]"))?;
            if hash.as_slice()[0] != 0x01 {
                return Err(Error::from_reason(format!(
                    "blobVersionedHashes[{index}] is not a version-1 KZG hash"
                )));
            }
            Ok(hash)
        })
        .collect()
}

fn parse_u256(value: &str, field: &str) -> Result<U256> {
    if let Some(hex) = value
        .strip_prefix("0x")
        .or_else(|| value.strip_prefix("0X"))
    {
        return U256::from_str_radix(hex, 16)
            .map_err(|error| Error::from_reason(format!("Invalid {field}: {error}")));
    }
    value
        .parse::<U256>()
        .map_err(|error| Error::from_reason(format!("Invalid {field}: {error}")))
}

fn parse_address(value: &str, field: &str) -> Result<Address> {
    value
        .parse::<Address>()
        .map_err(|error| Error::from_reason(format!("Invalid {field}: {error}")))
}

fn parse_b256(value: &str, field: &str) -> Result<B256> {
    value
        .parse::<B256>()
        .map_err(|error| Error::from_reason(format!("Invalid {field}: {error}")))
}

fn hex_b256(value: B256) -> String {
    format!("0x{}", hex::encode(value))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input_json(trace_root: B256) -> String {
        serde_json::json!({
            "l2ChainId": "420377",
            "l1ChainId": "11155111",
            "settlementContract": "0x0000000000000000000000000000000000b41d6e",
            "batchNumber": "1",
            "l2StartBlock": "1",
            "l2EndBlock": "2",
            "l1OriginNumber": "7000000",
            "l1OriginHash": format!("{:#x}", keccak256(b"l1-origin")),
            "parentBatchHash": format!("{:#x}", keccak256(b"parent")),
            "preStateRoot": format!("{:#x}", keccak256(b"pre")),
            "postStateRoot": format!("{:#x}", keccak256(b"post")),
            "l2EndBlockHash": format!("{:#x}", keccak256(b"block")),
            "l2MessagePasserStorageRoot": format!("{:#x}", keccak256(b"message-passer")),
            "transactionsRoot": format!("{:#x}", keccak256(b"transactions")),
            "transactionCount": "3",
            "withdrawalsRoot": "0x0000000000000000000000000000000000000000000000000000000000000000",
            "withdrawalCount": "0",
            "forcedQueueStart": "4",
            "forcedTransactionsConsumed": "4",
            "forcedTransactionsRoot": "0x0000000000000000000000000000000000000000000000000000000000000000",
            "forcedTransactionCount": "0",
            "executionTraceRoot": format!("{trace_root:#x}"),
            "traceLength": "3",
            "configVersion": "1",
            "configHash": format!("{:#x}", keccak256(b"config")),
            "codecVersion": "3",
            "compressionVersion": "1"
        })
        .to_string()
    }

    #[test]
    fn blob_header_round_trips_through_canonical_calldata() {
        let states = [keccak256(b"s0"), keccak256(b"s1"), keccak256(b"s2")];
        let trace = ExecutionTraceTreeV1::from_state_hashes(&states).unwrap();
        let blob_hashes = vec![format!(
            "0x01{}",
            hex::encode(&keccak256(b"blob").as_slice()[1..])
        )];
        let output = build_batch_header_v5_blob_json(
            input_json(trace.root()),
            Buffer::from(b"codec-v3".as_slice()),
            Buffer::from(b"zstd".as_slice()),
            blob_hashes,
        )
        .unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&output).unwrap();
        let calldata = hex::decode(
            parsed["submitCalldata"]
                .as_str()
                .unwrap()
                .trim_start_matches("0x"),
        )
        .unwrap();
        let decoded = decode_submit_batch_blob_calldata_v5(&calldata).unwrap();
        assert_eq!(
            decoded.hash(),
            parsed["headerHash"]
                .as_str()
                .unwrap()
                .parse::<B256>()
                .unwrap()
        );
        assert_eq!(decoded.codec_version, U256::from(3));
        assert_eq!(decoded.da_mode, U256::from(2));
    }

    #[test]
    fn rejects_non_kzg_and_empty_data() {
        let trace = ExecutionTraceTreeV1::from_state_hashes(&[keccak256(b"s0")]).unwrap();
        let bad_hash = format!("{:#x}", keccak256(b"not-version-one"));
        assert!(build_batch_header_v5_blob_json(
            input_json(trace.root()),
            Buffer::from(b"raw".as_slice()),
            Buffer::from(b"compressed".as_slice()),
            vec![bad_hash],
        )
        .is_err());
        assert!(build_batch_header_v5_blob_json(
            input_json(trace.root()),
            Buffer::from(Vec::<u8>::new()),
            Buffer::from(b"compressed".as_slice()),
            vec![format!("0x01{}", "11".repeat(31))],
        )
        .is_err());
    }
}
