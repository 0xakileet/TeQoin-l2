use alloy_primitives::{Address, B256};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use serde::{Deserialize, Serialize};
use teqoin_batch_codec::{
    DepositRecordV1, ForcedCallRecordV1, L1SourcePositionV1, TransactionKindV3,
};
use teqoin_derivation::{
    derive_l1_origin_transactions_v1, CanonicalL1BlockV1, CanonicalL1EventV1,
    L1OriginDerivationContextV1,
};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JsonDeriveL1OriginsV1 {
    l1_chain_id: String,
    l2_chain_id: String,
    settlement_contract: String,
    l2_bridge: String,
    canonical_blocks: Vec<JsonCanonicalL1BlockV1>,
    previous_deposit_source: Option<JsonL1SourcePositionV1>,
    forced_queue_start: String,
    events: Vec<JsonCanonicalL1EventV1>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JsonCanonicalL1BlockV1 {
    number: String,
    hash: String,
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
struct JsonCanonicalL1EventV1 {
    source: JsonL1SourcePositionV1,
    address: String,
    topics: Vec<String>,
    data: String,
    receipt_success: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct JsonDerivedL1OriginsV1 {
    l1_origin_number: String,
    l1_origin_hash: String,
    transactions: Vec<JsonDerivedTransactionV1>,
    deposits: Vec<JsonDerivedDepositV1>,
    forced_calls: Vec<JsonDerivedForcedCallV1>,
    last_deposit_source: Option<JsonOutputSourceV1>,
    forced_queue_start: String,
    forced_queue_end: String,
    total_gas_limit: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct JsonDerivedTransactionV1 {
    kind: &'static str,
    encoded: String,
    hash: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct JsonOutputSourceV1 {
    block_number: String,
    transaction_index: String,
    log_index: String,
    block_hash: String,
    transaction_hash: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct JsonDerivedDepositV1 {
    transaction_index: String,
    gas_limit: String,
    source: JsonOutputSourceV1,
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
    deposit_id: String,
    source_hash: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct JsonDerivedForcedCallV1 {
    transaction_index: String,
    source: JsonOutputSourceV1,
    queue_index: String,
    enqueuer: String,
    target: String,
    gas_limit: String,
    data: String,
    call_hash: String,
    source_hash: String,
}

/// Canonical producer-side derivation for testnet hard-fork L1-origin
/// transactions. All integer fields are decimal strings to avoid JavaScript
/// precision loss. Unknown JSON fields are rejected.
#[napi]
pub fn derive_l1_origin_transactions_v1_json(input: String) -> Result<String> {
    let input: JsonDeriveL1OriginsV1 = serde_json::from_str(&input)
        .map_err(|error| Error::from_reason(format!("invalid L1-origin V1 JSON: {error}")))?;
    let context = L1OriginDerivationContextV1 {
        l1_chain_id: parse_u64(&input.l1_chain_id, "l1ChainId")?,
        l2_chain_id: parse_u64(&input.l2_chain_id, "l2ChainId")?,
        settlement_contract: parse_address(&input.settlement_contract, "settlementContract")?,
        l2_bridge: parse_address(&input.l2_bridge, "l2Bridge")?,
        canonical_blocks: input
            .canonical_blocks
            .into_iter()
            .map(|block| {
                Ok(CanonicalL1BlockV1 {
                    number: parse_u64(&block.number, "canonicalBlocks.number")?,
                    hash: parse_b256(&block.hash, "canonicalBlocks.hash")?,
                })
            })
            .collect::<Result<Vec<_>>>()?,
        previous_deposit_source: input
            .previous_deposit_source
            .map(convert_source)
            .transpose()?,
        forced_queue_start: parse_u64(&input.forced_queue_start, "forcedQueueStart")?,
    };
    let events = input
        .events
        .into_iter()
        .map(|event| {
            Ok(CanonicalL1EventV1 {
                source: convert_source(event.source)?,
                address: parse_address(&event.address, "events.address")?,
                topics: event
                    .topics
                    .iter()
                    .map(|topic| parse_b256(topic, "events.topics"))
                    .collect::<Result<Vec<_>>>()?,
                data: parse_bytes(&event.data, "events.data")?,
                receipt_success: event.receipt_success,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    let derived = derive_l1_origin_transactions_v1(&context, &events)
        .map_err(|error| Error::from_reason(error.to_string()))?;

    let transactions = derived
        .transactions
        .iter()
        .zip(&derived.transaction_hashes)
        .map(|(transaction, hash)| JsonDerivedTransactionV1 {
            kind: match transaction.kind {
                TransactionKindV3::Deposit => "deposit",
                TransactionKindV3::Forced => "forced",
                TransactionKindV3::User => "user",
            },
            encoded: hex_bytes(&transaction.encoded),
            hash: hex_b256(*hash),
        })
        .collect();
    let output = JsonDerivedL1OriginsV1 {
        l1_origin_number: derived.l1_origin_number.to_string(),
        l1_origin_hash: hex_b256(derived.l1_origin_hash),
        transactions,
        deposits: derived.deposits.iter().map(output_deposit).collect(),
        forced_calls: derived.forced_calls.iter().map(output_forced).collect(),
        last_deposit_source: derived.last_deposit_source.as_ref().map(output_source),
        forced_queue_start: derived.forced_queue_start.to_string(),
        forced_queue_end: derived.forced_queue_end.to_string(),
        total_gas_limit: derived.total_gas_limit.to_string(),
    };
    serde_json::to_string(&output)
        .map_err(|error| Error::from_reason(format!("failed to serialize derivation: {error}")))
}

fn convert_source(source: JsonL1SourcePositionV1) -> Result<L1SourcePositionV1> {
    Ok(L1SourcePositionV1 {
        block_number: parse_u64(&source.block_number, "source.blockNumber")?,
        transaction_index: parse_u32(&source.transaction_index, "source.transactionIndex")?,
        log_index: parse_u32(&source.log_index, "source.logIndex")?,
        block_hash: parse_b256(&source.block_hash, "source.blockHash")?,
        transaction_hash: parse_b256(&source.transaction_hash, "source.transactionHash")?,
    })
}

fn output_source(source: &L1SourcePositionV1) -> JsonOutputSourceV1 {
    JsonOutputSourceV1 {
        block_number: source.block_number.to_string(),
        transaction_index: source.transaction_index.to_string(),
        log_index: source.log_index.to_string(),
        block_hash: hex_b256(source.block_hash),
        transaction_hash: hex_b256(source.transaction_hash),
    }
}

fn output_deposit(deposit: &DepositRecordV1) -> JsonDerivedDepositV1 {
    JsonDerivedDepositV1 {
        transaction_index: deposit.transaction_index.to_string(),
        gas_limit: deposit.gas_limit.to_string(),
        source: output_source(&deposit.source),
        source_chain_id: deposit.message.source_chain_id.to_string(),
        destination_chain_id: deposit.message.destination_chain_id.to_string(),
        l1_bridge: hex_address(deposit.message.l1_bridge),
        l2_bridge: hex_address(deposit.message.l2_bridge),
        nonce: deposit.message.nonce.to_string(),
        l1_token: hex_address(deposit.message.l1_token),
        l2_token: hex_address(deposit.message.l2_token),
        from: hex_address(deposit.message.from),
        to: hex_address(deposit.message.to),
        amount: deposit.message.amount.to_string(),
        deposit_id: hex_b256(deposit.deposit_id),
        source_hash: hex_b256(deposit.source_hash),
    }
}

fn output_forced(forced: &ForcedCallRecordV1) -> JsonDerivedForcedCallV1 {
    JsonDerivedForcedCallV1 {
        transaction_index: forced.transaction_index.to_string(),
        source: output_source(&forced.source),
        queue_index: forced.queue_index.to_string(),
        enqueuer: hex_address(forced.enqueuer),
        target: hex_address(forced.target),
        gas_limit: forced.gas_limit.to_string(),
        data: hex_bytes(&forced.data),
        call_hash: hex_b256(forced.call_hash),
        source_hash: hex_b256(forced.source_hash),
    }
}

fn parse_u32(value: &str, field: &str) -> Result<u32> {
    let value = parse_u64(value, field)?;
    u32::try_from(value).map_err(|_| Error::from_reason(format!("{field} exceeds uint32")))
}

fn parse_u64(value: &str, field: &str) -> Result<u64> {
    if let Some(value) = value
        .strip_prefix("0x")
        .or_else(|| value.strip_prefix("0X"))
    {
        return u64::from_str_radix(value, 16)
            .map_err(|error| Error::from_reason(format!("invalid {field}: {error}")));
    }
    value
        .parse::<u64>()
        .map_err(|error| Error::from_reason(format!("invalid {field}: {error}")))
}

fn parse_address(value: &str, field: &str) -> Result<Address> {
    Ok(Address::from_slice(&parse_fixed_hex(value, 20, field)?))
}

fn parse_b256(value: &str, field: &str) -> Result<B256> {
    Ok(B256::from_slice(&parse_fixed_hex(value, 32, field)?))
}

fn parse_fixed_hex(value: &str, length: usize, field: &str) -> Result<Vec<u8>> {
    let value = parse_bytes(value, field)?;
    if value.len() != length {
        return Err(Error::from_reason(format!(
            "{field} must be {length} bytes, got {}",
            value.len()
        )));
    }
    Ok(value)
}

fn parse_bytes(value: &str, field: &str) -> Result<Vec<u8>> {
    let value = value
        .strip_prefix("0x")
        .or_else(|| value.strip_prefix("0X"))
        .unwrap_or(value);
    if !value.len().is_multiple_of(2) {
        return Err(Error::from_reason(format!(
            "{field} must have an even number of hex digits"
        )));
    }
    hex::decode(value).map_err(|error| Error::from_reason(format!("invalid {field}: {error}")))
}

fn hex_address(value: Address) -> String {
    format!("0x{}", hex::encode(value))
}

fn hex_b256(value: B256) -> String {
    format!("0x{}", hex::encode(value))
}

fn hex_bytes(value: &[u8]) -> String {
    format!("0x{}", hex::encode(value))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ffi_derives_empty_canonical_range_without_number_precision_loss() {
        let input = serde_json::json!({
            "l1ChainId": "11155111",
            "l2ChainId": "420420",
            "settlementContract": "0x1111111111111111111111111111111111111111",
            "l2Bridge": "0x2222222222222222222222222222222222222222",
            "canonicalBlocks": [{
                "number": "9007199254740993",
                "hash": "0x3333333333333333333333333333333333333333333333333333333333333333"
            }],
            "previousDepositSource": null,
            "forcedQueueStart": "7",
            "events": []
        });
        let output = derive_l1_origin_transactions_v1_json(input.to_string()).unwrap();
        let output: serde_json::Value = serde_json::from_str(&output).unwrap();
        assert_eq!(output["l1OriginNumber"], "9007199254740993");
        assert_eq!(output["forcedQueueEnd"], "7");
        assert_eq!(output["transactions"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn ffi_rejects_unknown_input_fields() {
        let input = serde_json::json!({
            "l1ChainId": "1",
            "l2ChainId": "2",
            "settlementContract": "0x1111111111111111111111111111111111111111",
            "l2Bridge": "0x2222222222222222222222222222222222222222",
            "canonicalBlocks": [],
            "previousDepositSource": null,
            "forcedQueueStart": "0",
            "events": [],
            "unsafeIgnoredField": true
        });
        assert!(derive_l1_origin_transactions_v1_json(input.to_string()).is_err());
    }
}
