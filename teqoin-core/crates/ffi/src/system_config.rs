use alloy_primitives::{Address, B256, U256};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use serde::{Deserialize, Serialize};
use teqoin_l1_proof::{
    verify_execution_header, verify_system_config_v4_snapshot, Eip1186AccountProof,
    Eip1186StorageProof, SystemConfigV4Context,
};

const MAX_PROOF_JSON_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProofRequest {
    raw_header: String,
    expected_header_hash: String,
    l1_chain_id: String,
    l2_chain_id: String,
    system_config: String,
    settlement_contract: String,
    batch_number: String,
    expected_config_version: String,
    expected_config_hash: String,
    #[serde(default)]
    expected_code_hash: Option<String>,
    account_proof: AccountProofJson,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AccountProofJson {
    address: String,
    nonce: String,
    balance: String,
    #[serde(alias = "storageHash")]
    storage_root: String,
    code_hash: String,
    account_proof: Vec<String>,
    storage_proof: Vec<StorageProofJson>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StorageProofJson {
    key: String,
    value: String,
    proof: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProofResponse {
    schema: &'static str,
    l1_header: L1HeaderResponse,
    engine_config: EngineConfigResponse,
    derivation_config: DerivationConfigResponse,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct L1HeaderResponse {
    number: String,
    hash: String,
    state_root: String,
    timestamp: String,
    gas_limit: String,
    prev_randao: String,
    parent_beacon_block_root: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct EngineConfigResponse {
    batch_number: String,
    config_version: String,
    config_hash: String,
    l2_block_gas_limit: String,
    l2_block_time_seconds: String,
    max_sequencer_drift_seconds: String,
    max_l1_origin_lag_blocks: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DerivationConfigResponse {
    activation_batch: String,
    blocks_per_batch: String,
    origin_max_transactions_per_block: String,
    origin_max_gas_per_block: String,
    max_forced_call_gas: String,
    batch_codec_version: String,
    batch_compression_version: String,
    challenge_period: String,
    forced_inclusion_window: String,
    forced_inclusion_fee: String,
    proposer_bond: String,
    l1_base_fee_scalar: String,
    blob_base_fee_scalar: String,
    guardian: String,
    da_policy_count: String,
    da_policy_history_hash: String,
}

/// Verify a SystemConfig V4 EIP-1186 proof against a raw L1 execution header.
/// The returned Engine envelope contains only values authenticated by the
/// header state root; RPC-decoded fields are never accepted as consensus input.
#[napi]
pub fn verify_system_config_v4_proof_json(request_json: String) -> Result<String> {
    if request_json.len() > MAX_PROOF_JSON_BYTES {
        return Err(Error::from_reason("SystemConfig proof JSON exceeds 64 MiB"));
    }
    let request: ProofRequest = serde_json::from_str(&request_json)
        .map_err(|error| Error::from_reason(format!("invalid SystemConfig proof JSON: {error}")))?;

    let raw_header = parse_hex_bytes(&request.raw_header, "rawHeader")?;
    let expected_header_hash = parse_b256(&request.expected_header_hash, "expectedHeaderHash")?;
    let header = verify_execution_header(&raw_header, expected_header_hash)
        .map_err(|error| Error::from_reason(error.to_string()))?;
    let parent_beacon_block_root = header.parent_beacon_block_root().ok_or_else(|| {
        Error::from_reason("authenticated L1 header is missing parentBeaconBlockRoot")
    })?;

    let account = &request.account_proof;
    let code_hash = parse_b256(&account.code_hash, "accountProof.codeHash")?;
    if let Some(expected) = request.expected_code_hash.as_deref() {
        if parse_b256(expected, "expectedCodeHash")? != code_hash {
            return Err(Error::from_reason(
                "authenticated account code hash differs from pinned expectedCodeHash",
            ));
        }
    }
    let account_proof = Eip1186AccountProof {
        address: parse_address(&account.address, "accountProof.address")?,
        nonce: parse_u64_quantity(&account.nonce, "accountProof.nonce")?,
        balance: parse_u256(&account.balance, "accountProof.balance")?,
        storage_root: parse_b256(&account.storage_root, "accountProof.storageRoot")?,
        code_hash,
        account_proof: parse_proof_nodes(&account.account_proof, "accountProof.accountProof")?,
        storage_proofs: account
            .storage_proof
            .iter()
            .enumerate()
            .map(|(index, proof)| {
                Ok(Eip1186StorageProof {
                    slot: parse_u256(&proof.key, "accountProof.storageProof[].key")?,
                    value: parse_u256(&proof.value, "accountProof.storageProof[].value")?,
                    proof: parse_proof_nodes(
                        &proof.proof,
                        &format!("accountProof.storageProof[{index}].proof"),
                    )?,
                })
            })
            .collect::<Result<Vec<_>>>()?,
    };
    let context = SystemConfigV4Context {
        l1_chain_id: parse_u256(&request.l1_chain_id, "l1ChainId")?,
        l2_chain_id: parse_u256(&request.l2_chain_id, "l2ChainId")?,
        system_config: parse_address(&request.system_config, "systemConfig")?,
        settlement_contract: parse_address(&request.settlement_contract, "settlementContract")?,
        batch_number: parse_u256(&request.batch_number, "batchNumber")?,
        expected_config_version: parse_u256(
            &request.expected_config_version,
            "expectedConfigVersion",
        )?,
        expected_config_hash: parse_b256(&request.expected_config_hash, "expectedConfigHash")?,
    };
    let authenticated = verify_system_config_v4_snapshot(&header, &account_proof, &context)
        .map_err(|error| Error::from_reason(error.to_string()))?;
    let snapshot = authenticated.snapshot;
    let response = ProofResponse {
        schema: "teqoin-authenticated-system-config-v4-v1",
        l1_header: L1HeaderResponse {
            number: authenticated.l1_block_number.to_string(),
            hash: hex_b256(authenticated.l1_block_hash),
            state_root: hex_b256(header.state_root()),
            timestamp: authenticated.l1_block_timestamp.to_string(),
            gas_limit: header.gas_limit().to_string(),
            prev_randao: hex_b256(header.prev_randao()),
            parent_beacon_block_root: hex_b256(parent_beacon_block_root),
        },
        engine_config: EngineConfigResponse {
            batch_number: authenticated.batch_number.to_string(),
            config_version: authenticated.config_version.to_string(),
            config_hash: hex_b256(snapshot.config_hash),
            l2_block_gas_limit: snapshot.l2_block_gas_limit.to_string(),
            l2_block_time_seconds: snapshot.l2_block_time_seconds.to_string(),
            max_sequencer_drift_seconds: snapshot.max_sequencer_drift_seconds.to_string(),
            max_l1_origin_lag_blocks: snapshot.max_l1_origin_lag_blocks.to_string(),
        },
        derivation_config: DerivationConfigResponse {
            activation_batch: snapshot.activation_batch.to_string(),
            blocks_per_batch: snapshot.blocks_per_batch.to_string(),
            origin_max_transactions_per_block: snapshot
                .origin_max_transactions_per_block
                .to_string(),
            origin_max_gas_per_block: snapshot.origin_max_gas_per_block.to_string(),
            max_forced_call_gas: snapshot.max_forced_call_gas.to_string(),
            batch_codec_version: snapshot.batch_codec_version.to_string(),
            batch_compression_version: snapshot.batch_compression_version.to_string(),
            challenge_period: snapshot.challenge_period.to_string(),
            forced_inclusion_window: snapshot.forced_inclusion_window.to_string(),
            forced_inclusion_fee: snapshot.forced_inclusion_fee.to_string(),
            proposer_bond: snapshot.proposer_bond.to_string(),
            l1_base_fee_scalar: snapshot.l1_base_fee_scalar.to_string(),
            blob_base_fee_scalar: snapshot.blob_base_fee_scalar.to_string(),
            guardian: hex_address(snapshot.guardian),
            da_policy_count: snapshot.da_policy_count.to_string(),
            da_policy_history_hash: hex_b256(snapshot.da_policy_history_hash),
        },
    };
    serde_json::to_string(&response)
        .map_err(|error| Error::from_reason(format!("cannot encode proof result: {error}")))
}

fn parse_proof_nodes(values: &[String], field: &str) -> Result<Vec<Vec<u8>>> {
    values
        .iter()
        .enumerate()
        .map(|(index, value)| parse_hex_bytes(value, &format!("{field}[{index}]")))
        .collect()
}

fn parse_hex_bytes(value: &str, field: &str) -> Result<Vec<u8>> {
    let raw = value
        .strip_prefix("0x")
        .or_else(|| value.strip_prefix("0X"))
        .unwrap_or(value);
    if !raw.len().is_multiple_of(2) {
        return Err(Error::from_reason(format!("{field} has odd-length hex")));
    }
    hex::decode(raw).map_err(|_| Error::from_reason(format!("{field} is not valid hex")))
}

fn parse_b256(value: &str, field: &str) -> Result<B256> {
    let bytes = parse_hex_bytes(value, field)?;
    if bytes.len() != 32 {
        return Err(Error::from_reason(format!("{field} must be 32 bytes")));
    }
    Ok(B256::from_slice(&bytes))
}

fn parse_address(value: &str, field: &str) -> Result<Address> {
    let bytes = parse_hex_bytes(value, field)?;
    if bytes.len() != 20 {
        return Err(Error::from_reason(format!("{field} must be 20 bytes")));
    }
    Ok(Address::from_slice(&bytes))
}

fn parse_u64_quantity(value: &str, field: &str) -> Result<u64> {
    let parsed = parse_u256(value, field)?;
    if parsed > U256::from(u64::MAX) {
        return Err(Error::from_reason(format!("{field} exceeds uint64")));
    }
    Ok(parsed.to::<u64>())
}

fn parse_u256(value: &str, field: &str) -> Result<U256> {
    let parsed = if let Some(raw) = value
        .strip_prefix("0x")
        .or_else(|| value.strip_prefix("0X"))
    {
        if raw.is_empty() {
            return Err(Error::from_reason(format!(
                "{field} is an empty hex quantity"
            )));
        }
        U256::from_str_radix(raw, 16)
    } else {
        U256::from_str_radix(value, 10)
    };
    parsed.map_err(|_| Error::from_reason(format!("{field} is not a uint256 quantity")))
}

fn hex_b256(value: B256) -> String {
    format!("0x{}", hex::encode(value))
}

fn hex_address(value: Address) -> String {
    format!("0x{}", hex::encode(value))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quantities_accept_rpc_hex_and_decimal_without_precision_loss() {
        assert_eq!(parse_u256("0x100", "value").unwrap(), U256::from(256));
        assert_eq!(parse_u256("256", "value").unwrap(), U256::from(256));
        assert!(parse_u256("0x", "value").is_err());
        assert!(parse_u64_quantity("18446744073709551616", "value").is_err());
    }

    #[test]
    fn proof_json_rejects_unknown_fields_and_oversized_input() {
        let unknown = r#"{"unknown":true}"#;
        assert!(verify_system_config_v4_proof_json(unknown.into()).is_err());
        assert!(verify_system_config_v4_proof_json("x".repeat(MAX_PROOF_JSON_BYTES + 1)).is_err());
    }
}
