use alloy_primitives::{Address, B256, U256};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use serde::Deserialize;
use teqoin_batch_codec::{
    artifact_commitments_v3, decode_fault_proof_batch_v3, encode_fault_proof_batch_v3,
    CanonicalTransactionV3, DepositRecordV1, ExecutionBlockV3, FaultProofBatchV3,
    ForcedCallRecordV1, ForcedExecutionResultV1, L1SourcePositionV1, TransactionKindV3,
    WithdrawalRecordV3, DERIVATION_VERSION_V1, FP_CODEC_VERSION_V3, MAX_FP_BLOCKS_V3,
    MAX_FP_DEPOSITS_V3, MAX_FP_FORCED_CALLS_V3, MAX_FP_TRANSACTIONS_V3, MAX_FP_WITHDRAWALS_V3,
};
use teqoin_commitments::{DepositMessageV1, WithdrawalMessageV3};
use teqoin_types::TeQoinError;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JsonFaultProofBatchV3 {
    l2_chain_id: String,
    l1_chain_id: String,
    settlement_contract: String,
    batch_number: String,
    l2_start_block: String,
    l2_end_block: String,
    l1_origin_number: String,
    l1_origin_hash: String,
    config_version: String,
    config_hash: String,
    forced_queue_start: String,
    forced_queue_end: String,
    agreed_parent_block_hash: String,
    agreed_pre_state_root: String,
    claimed_post_state_root: String,
    blocks: Vec<JsonExecutionBlockV3>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JsonExecutionBlockV3 {
    number: String,
    parent_hash: String,
    claimed_block_hash: String,
    l1_origin_number: String,
    l1_origin_hash: String,
    timestamp: String,
    coinbase: String,
    gas_limit: String,
    claimed_gas_used: String,
    base_fee_per_gas: String,
    prev_randao: String,
    extra_data: String,
    parent_beacon_block_root: Option<String>,
    claimed_transactions_root: String,
    claimed_receipts_root: String,
    claimed_logs_bloom_hash: String,
    claimed_post_state_root: String,
    transactions: Vec<JsonCanonicalTransactionV3>,
    deposits: Vec<JsonDepositRecordV1>,
    forced_calls: Vec<JsonForcedCallRecordV1>,
    withdrawals: Vec<JsonWithdrawalRecordV3>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JsonCanonicalTransactionV3 {
    kind: String,
    encoded: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JsonL1SourcePositionV1 {
    block_number: String,
    transaction_index: String,
    log_index: String,
    block_hash: String,
    transaction_hash: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JsonDepositMessageV1 {
    source_chain_id: String,
    destination_chain_id: String,
    l1_bridge: String,
    l2_bridge: String,
    nonce: String,
    l1_token: String,
    l2_token: String,
    from: String,
    to: String,
    amount: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JsonDepositRecordV1 {
    transaction_index: String,
    gas_limit: String,
    source: JsonL1SourcePositionV1,
    message: JsonDepositMessageV1,
    deposit_id: String,
    source_hash: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JsonForcedExecutionResultV1 {
    success: bool,
    gas_used: String,
    return_data_hash: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JsonForcedCallRecordV1 {
    transaction_index: String,
    source: JsonL1SourcePositionV1,
    queue_index: String,
    enqueuer: String,
    target: String,
    gas_limit: String,
    data: String,
    call_hash: String,
    source_hash: String,
    result: JsonForcedExecutionResultV1,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JsonWithdrawalMessageV3 {
    source_chain_id: String,
    destination_chain_id: String,
    l2_message_passer: String,
    l2_sender: String,
    l1_bridge: String,
    nonce: String,
    token: String,
    from: String,
    to: String,
    amount: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JsonWithdrawalRecordV3 {
    transaction_index: String,
    log_index: String,
    message: JsonWithdrawalMessageV3,
}

#[napi(object)]
pub struct JsFaultProofBatchV3Summary {
    pub codec_version: u32,
    pub derivation_version: u32,
    pub batch_number: String,
    pub l2_start_block: String,
    pub l2_end_block: String,
    pub l1_origin_number: String,
    pub config_version: String,
    pub forced_queue_start: String,
    pub forced_queue_end: String,
    pub block_count: u32,
    pub transaction_count: u32,
    pub withdrawal_count: u32,
    pub forced_transaction_count: u32,
    pub transactions_root: String,
    pub withdrawals_root: String,
    pub forced_transactions_root: String,
    pub terminal_block_hash: String,
    pub terminal_post_state_root: String,
    pub hash: String,
    pub size: u32,
}

#[napi(object)]
pub struct JsEncodeFaultProofBatchV3Result {
    pub data: Buffer,
    pub summary: JsFaultProofBatchV3Summary,
}

#[napi(object)]
pub struct JsFaultProofBatchV3Validation {
    pub valid: bool,
    pub errors: Vec<String>,
}

/// Stable, machine-readable aggregate capacity verdict used by the producer's
/// pre-canonicalization sealing gate. Structural or commitment errors still
/// throw; only a genuine aggregate bound returns `fits = false`.
#[napi(object)]
pub struct JsFaultProofBatchV3Capacity {
    pub fits: bool,
    pub violation: Option<String>,
    pub block_count: u32,
    pub transaction_count: u32,
    pub deposit_count: u32,
    pub forced_call_count: u32,
    pub withdrawal_count: u32,
    pub uncompressed_size: Option<u32>,
}

/// Encode the canonical Codec V3 artifact from a strict JSON DTO.
///
/// All integer fields are decimal or 0x-prefixed strings so JavaScript never
/// truncates uint64/uint256 consensus values.
#[napi]
pub fn encode_fault_proof_batch_v3_json(
    batch_json: String,
) -> Result<JsEncodeFaultProofBatchV3Result> {
    let json: JsonFaultProofBatchV3 = serde_json::from_str(&batch_json)
        .map_err(|error| Error::from_reason(format!("invalid Codec V3 JSON: {error}")))?;
    let batch = convert_batch(json)?;
    let data = encode_fault_proof_batch_v3(&batch).map_err(codec_error)?;
    let summary = summarize(&batch, &data)?;
    Ok(JsEncodeFaultProofBatchV3Result {
        data: Buffer::from(data),
        summary,
    })
}

/// Decode and validate canonical Codec V3 bytes, returning consensus metadata.
#[napi]
pub fn decode_fault_proof_batch_v3_summary(data: Buffer) -> Result<JsFaultProofBatchV3Summary> {
    let batch = decode_fault_proof_batch_v3(&data).map_err(codec_error)?;
    summarize(&batch, &data)
}

/// Validate canonical Codec V3 bytes without throwing for malformed payloads.
#[napi]
pub fn validate_fault_proof_batch_v3(data: Buffer) -> JsFaultProofBatchV3Validation {
    match decode_fault_proof_batch_v3(&data) {
        Ok(_) => JsFaultProofBatchV3Validation {
            valid: true,
            errors: Vec::new(),
        },
        Err(error) => JsFaultProofBatchV3Validation {
            valid: false,
            errors: vec![error.to_string()],
        },
    }
}

/// Assess the exact Codec V3 aggregate bounds without making JavaScript parse
/// human-readable Rust errors. A successful verdict includes the canonical
/// encoded size. Byte overflow is reported as `UNCOMPRESSED_BYTES`; malformed
/// batches and non-capacity validation failures remain hard errors.
#[napi]
pub fn assess_fault_proof_batch_v3_capacity_json(
    batch_json: String,
) -> Result<JsFaultProofBatchV3Capacity> {
    let json: JsonFaultProofBatchV3 = serde_json::from_str(&batch_json)
        .map_err(|error| Error::from_reason(format!("invalid Codec V3 JSON: {error}")))?;
    let batch = convert_batch(json)?;
    let counts = capacity_counts(&batch)?;

    let violation = if counts.block_count > MAX_FP_BLOCKS_V3 {
        Some("BLOCK_COUNT")
    } else if counts.transaction_count > MAX_FP_TRANSACTIONS_V3 {
        Some("TRANSACTION_COUNT")
    } else if counts.deposit_count > MAX_FP_DEPOSITS_V3 {
        Some("DEPOSIT_COUNT")
    } else if counts.forced_call_count > MAX_FP_FORCED_CALLS_V3 {
        Some("FORCED_CALL_COUNT")
    } else if counts.withdrawal_count > MAX_FP_WITHDRAWALS_V3 {
        Some("WITHDRAWAL_COUNT")
    } else {
        None
    };
    if let Some(violation) = violation {
        return capacity_verdict(&counts, false, Some(violation), None);
    }
    match encode_fault_proof_batch_v3(&batch) {
        Ok(data) => capacity_verdict(&counts, true, None, Some(data.len())),
        Err(TeQoinError::InvalidInput(message))
            if message == "fault-proof V3 batch exceeds size limit" =>
        {
            capacity_verdict(&counts, false, Some("UNCOMPRESSED_BYTES"), None)
        }
        Err(error) => Err(codec_error(error)),
    }
}

#[derive(Debug)]
struct CapacityCounts {
    block_count: usize,
    transaction_count: usize,
    deposit_count: usize,
    forced_call_count: usize,
    withdrawal_count: usize,
}

fn capacity_counts(batch: &FaultProofBatchV3) -> Result<CapacityCounts> {
    if batch.blocks.is_empty() {
        return Err(Error::from_reason("Codec V3 batch has no blocks"));
    }
    let mut transaction_count = 0usize;
    let mut deposit_count = 0usize;
    let mut forced_call_count = 0usize;
    let mut withdrawal_count = 0usize;
    for block in &batch.blocks {
        transaction_count = transaction_count
            .checked_add(block.transactions.len())
            .ok_or_else(|| Error::from_reason("Codec V3 transaction count overflow"))?;
        deposit_count = deposit_count
            .checked_add(block.deposits.len())
            .ok_or_else(|| Error::from_reason("Codec V3 deposit count overflow"))?;
        forced_call_count = forced_call_count
            .checked_add(block.forced_calls.len())
            .ok_or_else(|| Error::from_reason("Codec V3 forced-call count overflow"))?;
        withdrawal_count = withdrawal_count
            .checked_add(block.withdrawals.len())
            .ok_or_else(|| Error::from_reason("Codec V3 withdrawal count overflow"))?;
    }
    Ok(CapacityCounts {
        block_count: batch.blocks.len(),
        transaction_count,
        deposit_count,
        forced_call_count,
        withdrawal_count,
    })
}

fn capacity_verdict(
    counts: &CapacityCounts,
    fits: bool,
    violation: Option<&str>,
    uncompressed_size: Option<usize>,
) -> Result<JsFaultProofBatchV3Capacity> {
    Ok(JsFaultProofBatchV3Capacity {
        fits,
        violation: violation.map(str::to_owned),
        block_count: checked_u32(counts.block_count, "block count")?,
        transaction_count: checked_u32(counts.transaction_count, "transaction count")?,
        deposit_count: checked_u32(counts.deposit_count, "deposit count")?,
        forced_call_count: checked_u32(counts.forced_call_count, "forced-call count")?,
        withdrawal_count: checked_u32(counts.withdrawal_count, "withdrawal count")?,
        uncompressed_size: uncompressed_size
            .map(|value| checked_u32(value, "uncompressed size"))
            .transpose()?,
    })
}

fn summarize(batch: &FaultProofBatchV3, data: &[u8]) -> Result<JsFaultProofBatchV3Summary> {
    let commitments = artifact_commitments_v3(batch).map_err(codec_error)?;
    let terminal = batch
        .blocks
        .last()
        .ok_or_else(|| Error::from_reason("Codec V3 batch has no terminal block"))?;
    Ok(JsFaultProofBatchV3Summary {
        codec_version: FP_CODEC_VERSION_V3 as u32,
        derivation_version: DERIVATION_VERSION_V1 as u32,
        batch_number: batch.batch_number.to_string(),
        l2_start_block: batch.l2_start_block.to_string(),
        l2_end_block: batch.l2_end_block.to_string(),
        l1_origin_number: batch.l1_origin_number.to_string(),
        config_version: batch.config_version.to_string(),
        forced_queue_start: batch.forced_queue_start.to_string(),
        forced_queue_end: batch.forced_queue_end.to_string(),
        block_count: checked_u32(batch.blocks.len(), "block count")?,
        transaction_count: commitments.transaction_count,
        withdrawal_count: commitments.withdrawal_count,
        forced_transaction_count: commitments.forced_transaction_count,
        transactions_root: hex_b256(commitments.transactions_root),
        withdrawals_root: hex_b256(commitments.withdrawals_root),
        forced_transactions_root: hex_b256(commitments.forced_transactions_root),
        terminal_block_hash: hex_b256(terminal.claimed_block_hash),
        terminal_post_state_root: hex_b256(terminal.claimed_post_state_root),
        hash: hex_b256(teqoin_batch_codec::hash_batch(data)),
        size: checked_u32(data.len(), "encoded size")?,
    })
}

fn convert_batch(json: JsonFaultProofBatchV3) -> Result<FaultProofBatchV3> {
    Ok(FaultProofBatchV3 {
        l2_chain_id: parse_u64(&json.l2_chain_id, "l2ChainId")?,
        l1_chain_id: parse_u64(&json.l1_chain_id, "l1ChainId")?,
        settlement_contract: parse_address(&json.settlement_contract, "settlementContract")?,
        batch_number: parse_u64(&json.batch_number, "batchNumber")?,
        l2_start_block: parse_u64(&json.l2_start_block, "l2StartBlock")?,
        l2_end_block: parse_u64(&json.l2_end_block, "l2EndBlock")?,
        l1_origin_number: parse_u64(&json.l1_origin_number, "l1OriginNumber")?,
        l1_origin_hash: parse_b256(&json.l1_origin_hash, "l1OriginHash")?,
        config_version: parse_u64(&json.config_version, "configVersion")?,
        config_hash: parse_b256(&json.config_hash, "configHash")?,
        forced_queue_start: parse_u64(&json.forced_queue_start, "forcedQueueStart")?,
        forced_queue_end: parse_u64(&json.forced_queue_end, "forcedQueueEnd")?,
        agreed_parent_block_hash: parse_b256(
            &json.agreed_parent_block_hash,
            "agreedParentBlockHash",
        )?,
        agreed_pre_state_root: parse_b256(&json.agreed_pre_state_root, "agreedPreStateRoot")?,
        claimed_post_state_root: parse_b256(&json.claimed_post_state_root, "claimedPostStateRoot")?,
        blocks: json
            .blocks
            .into_iter()
            .map(convert_block)
            .collect::<Result<Vec<_>>>()?,
    })
}

fn convert_block(json: JsonExecutionBlockV3) -> Result<ExecutionBlockV3> {
    Ok(ExecutionBlockV3 {
        number: parse_u64(&json.number, "block.number")?,
        parent_hash: parse_b256(&json.parent_hash, "block.parentHash")?,
        claimed_block_hash: parse_b256(&json.claimed_block_hash, "block.claimedBlockHash")?,
        l1_origin_number: parse_u64(&json.l1_origin_number, "block.l1OriginNumber")?,
        l1_origin_hash: parse_b256(&json.l1_origin_hash, "block.l1OriginHash")?,
        timestamp: parse_u64(&json.timestamp, "block.timestamp")?,
        coinbase: parse_address(&json.coinbase, "block.coinbase")?,
        gas_limit: parse_u64(&json.gas_limit, "block.gasLimit")?,
        claimed_gas_used: parse_u64(&json.claimed_gas_used, "block.claimedGasUsed")?,
        base_fee_per_gas: parse_u256(&json.base_fee_per_gas, "block.baseFeePerGas")?,
        prev_randao: parse_b256(&json.prev_randao, "block.prevRandao")?,
        extra_data: parse_bytes(&json.extra_data, "block.extraData")?,
        parent_beacon_block_root: json
            .parent_beacon_block_root
            .as_deref()
            .map(|value| parse_b256(value, "block.parentBeaconBlockRoot"))
            .transpose()?,
        claimed_transactions_root: parse_b256(
            &json.claimed_transactions_root,
            "block.claimedTransactionsRoot",
        )?,
        claimed_receipts_root: parse_b256(
            &json.claimed_receipts_root,
            "block.claimedReceiptsRoot",
        )?,
        claimed_logs_bloom_hash: parse_b256(
            &json.claimed_logs_bloom_hash,
            "block.claimedLogsBloomHash",
        )?,
        claimed_post_state_root: parse_b256(
            &json.claimed_post_state_root,
            "block.claimedPostStateRoot",
        )?,
        transactions: json
            .transactions
            .into_iter()
            .map(convert_transaction)
            .collect::<Result<Vec<_>>>()?,
        deposits: json
            .deposits
            .into_iter()
            .map(convert_deposit)
            .collect::<Result<Vec<_>>>()?,
        forced_calls: json
            .forced_calls
            .into_iter()
            .map(convert_forced_call)
            .collect::<Result<Vec<_>>>()?,
        withdrawals: json
            .withdrawals
            .into_iter()
            .map(convert_withdrawal)
            .collect::<Result<Vec<_>>>()?,
    })
}

fn convert_transaction(json: JsonCanonicalTransactionV3) -> Result<CanonicalTransactionV3> {
    let kind = match json.kind.as_str() {
        "user" => TransactionKindV3::User,
        "deposit" => TransactionKindV3::Deposit,
        "forced" => TransactionKindV3::Forced,
        other => {
            return Err(Error::from_reason(format!(
                "unknown Codec V3 transaction kind: {other}"
            )))
        }
    };
    Ok(CanonicalTransactionV3 {
        kind,
        encoded: parse_bytes(&json.encoded, "transaction.encoded")?,
    })
}

fn convert_source(json: JsonL1SourcePositionV1) -> Result<L1SourcePositionV1> {
    Ok(L1SourcePositionV1 {
        block_number: parse_u64(&json.block_number, "source.blockNumber")?,
        transaction_index: parse_u32(&json.transaction_index, "source.transactionIndex")?,
        log_index: parse_u32(&json.log_index, "source.logIndex")?,
        block_hash: parse_b256(&json.block_hash, "source.blockHash")?,
        transaction_hash: parse_b256(&json.transaction_hash, "source.transactionHash")?,
    })
}

fn convert_deposit(json: JsonDepositRecordV1) -> Result<DepositRecordV1> {
    Ok(DepositRecordV1 {
        transaction_index: parse_u32(&json.transaction_index, "deposit.transactionIndex")?,
        gas_limit: parse_u64(&json.gas_limit, "deposit.gasLimit")?,
        source: convert_source(json.source)?,
        message: DepositMessageV1 {
            source_chain_id: parse_u256(&json.message.source_chain_id, "deposit.sourceChainId")?,
            destination_chain_id: parse_u256(
                &json.message.destination_chain_id,
                "deposit.destinationChainId",
            )?,
            l1_bridge: parse_address(&json.message.l1_bridge, "deposit.l1Bridge")?,
            l2_bridge: parse_address(&json.message.l2_bridge, "deposit.l2Bridge")?,
            nonce: parse_u256(&json.message.nonce, "deposit.nonce")?,
            l1_token: parse_address(&json.message.l1_token, "deposit.l1Token")?,
            l2_token: parse_address(&json.message.l2_token, "deposit.l2Token")?,
            from: parse_address(&json.message.from, "deposit.from")?,
            to: parse_address(&json.message.to, "deposit.to")?,
            amount: parse_u256(&json.message.amount, "deposit.amount")?,
        },
        deposit_id: parse_b256(&json.deposit_id, "deposit.depositId")?,
        source_hash: parse_b256(&json.source_hash, "deposit.sourceHash")?,
    })
}

fn convert_forced_call(json: JsonForcedCallRecordV1) -> Result<ForcedCallRecordV1> {
    Ok(ForcedCallRecordV1 {
        transaction_index: parse_u32(&json.transaction_index, "forced.transactionIndex")?,
        source: convert_source(json.source)?,
        queue_index: parse_u64(&json.queue_index, "forced.queueIndex")?,
        enqueuer: parse_address(&json.enqueuer, "forced.enqueuer")?,
        target: parse_address(&json.target, "forced.target")?,
        gas_limit: parse_u64(&json.gas_limit, "forced.gasLimit")?,
        data: parse_bytes(&json.data, "forced.data")?,
        call_hash: parse_b256(&json.call_hash, "forced.callHash")?,
        source_hash: parse_b256(&json.source_hash, "forced.sourceHash")?,
        result: ForcedExecutionResultV1 {
            success: json.result.success,
            gas_used: parse_u64(&json.result.gas_used, "forced.result.gasUsed")?,
            return_data_hash: parse_b256(
                &json.result.return_data_hash,
                "forced.result.returnDataHash",
            )?,
        },
    })
}

fn convert_withdrawal(json: JsonWithdrawalRecordV3) -> Result<WithdrawalRecordV3> {
    Ok(WithdrawalRecordV3 {
        transaction_index: parse_u32(&json.transaction_index, "withdrawal.transactionIndex")?,
        log_index: parse_u32(&json.log_index, "withdrawal.logIndex")?,
        message: WithdrawalMessageV3 {
            source_chain_id: parse_u256(&json.message.source_chain_id, "withdrawal.sourceChainId")?,
            destination_chain_id: parse_u256(
                &json.message.destination_chain_id,
                "withdrawal.destinationChainId",
            )?,
            l2_message_passer: parse_address(
                &json.message.l2_message_passer,
                "withdrawal.l2MessagePasser",
            )?,
            l2_sender: parse_address(&json.message.l2_sender, "withdrawal.l2Sender")?,
            l1_bridge: parse_address(&json.message.l1_bridge, "withdrawal.l1Bridge")?,
            nonce: parse_u256(&json.message.nonce, "withdrawal.nonce")?,
            token: parse_address(&json.message.token, "withdrawal.token")?,
            from: parse_address(&json.message.from, "withdrawal.from")?,
            to: parse_address(&json.message.to, "withdrawal.to")?,
            amount: parse_u256(&json.message.amount, "withdrawal.amount")?,
        },
    })
}

fn parse_u32(value: &str, field: &str) -> Result<u32> {
    let parsed = parse_u64(value, field)?;
    u32::try_from(parsed)
        .map_err(|_| Error::from_reason(format!("{field} does not fit uint32: {value}")))
}

fn parse_u64(value: &str, field: &str) -> Result<u64> {
    if let Some(hex) = value
        .strip_prefix("0x")
        .or_else(|| value.strip_prefix("0X"))
    {
        return u64::from_str_radix(hex, 16)
            .map_err(|error| Error::from_reason(format!("invalid {field}: {error}")));
    }
    value
        .parse::<u64>()
        .map_err(|error| Error::from_reason(format!("invalid {field}: {error}")))
}

fn parse_u256(value: &str, field: &str) -> Result<U256> {
    if let Some(hex) = value
        .strip_prefix("0x")
        .or_else(|| value.strip_prefix("0X"))
    {
        return U256::from_str_radix(hex, 16)
            .map_err(|error| Error::from_reason(format!("invalid {field}: {error}")));
    }
    value
        .parse::<U256>()
        .map_err(|error| Error::from_reason(format!("invalid {field}: {error}")))
}

fn parse_address(value: &str, field: &str) -> Result<Address> {
    let bytes = parse_fixed_hex(value, 20, field)?;
    Ok(Address::from_slice(&bytes))
}

fn parse_b256(value: &str, field: &str) -> Result<B256> {
    let bytes = parse_fixed_hex(value, 32, field)?;
    Ok(B256::from_slice(&bytes))
}

fn parse_fixed_hex(value: &str, length: usize, field: &str) -> Result<Vec<u8>> {
    let bytes = parse_bytes(value, field)?;
    if bytes.len() != length {
        return Err(Error::from_reason(format!(
            "{field} must be {length} bytes, got {}",
            bytes.len()
        )));
    }
    Ok(bytes)
}

fn parse_bytes(value: &str, field: &str) -> Result<Vec<u8>> {
    let clean = value
        .strip_prefix("0x")
        .or_else(|| value.strip_prefix("0X"))
        .unwrap_or(value);
    if !clean.len().is_multiple_of(2) {
        return Err(Error::from_reason(format!(
            "{field} must contain an even number of hex digits"
        )));
    }
    hex::decode(clean).map_err(|error| Error::from_reason(format!("invalid {field}: {error}")))
}

fn checked_u32(value: usize, field: &str) -> Result<u32> {
    u32::try_from(value).map_err(|_| Error::from_reason(format!("{field} exceeds uint32")))
}

fn codec_error(error: impl std::fmt::Display) -> Error {
    Error::from_reason(error.to_string())
}

fn hex_b256(value: B256) -> String {
    format!("0x{}", hex::encode(value))
}
