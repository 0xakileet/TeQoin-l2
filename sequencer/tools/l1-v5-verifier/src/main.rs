use std::{env, fs, path::Path};

use alloy_primitives::{Address, B256};
use serde::{Deserialize, Serialize};
use teqoin_derivation::{
    verify_blob_batch_v1, BlobSidecarV1, DerivationContextV1, EthereumCkzgVerifier,
    VerifiedL1DataV1, BLOB_BYTES,
};
use teqoin_l1_proof::{
    ordered_trie_root, verify_complete_block_body, verify_execution_header, VerifiedBlockBody,
    VerifiedHeaderChain,
};
use teqoin_merkle::keccak256;

const EVIDENCE_SCHEMA: &str = "teqoin.l1BlobEvidence.v1";
const RESULT_SCHEMA: &str = "teqoin.l1BlobVerification.v1";
const MAX_EVIDENCE_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EvidenceBundle {
    schema: String,
    context: ContextJson,
    expected_first_parent: String,
    finalized_anchor: String,
    headers: Vec<HeaderJson>,
    bodies: Vec<BodyJson>,
    batch_transaction_hash: String,
    sidecars: Vec<SidecarJson>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ContextJson {
    l1_chain_id: String,
    l2_chain_id: String,
    settlement_contract: String,
    l2_bridge: String,
    previous_batch_hash: String,
    previous_deposit_source: Option<SourceJson>,
    event_scan_start: String,
    origin_max_transactions_per_block: String,
    origin_max_gas_per_block: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SourceJson {
    block_number: String,
    transaction_index: String,
    log_index: String,
    block_hash: String,
    transaction_hash: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HeaderJson {
    hash: String,
    raw: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BodyJson {
    block_number: String,
    block_hash: String,
    transactions: Vec<String>,
    receipts: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SidecarJson {
    blob: String,
    commitment: String,
    proof: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct VerificationResult {
    schema: &'static str,
    ok: bool,
    evidence_hash: String,
    l1_chain_id: String,
    l2_chain_id: String,
    settlement_contract: String,
    l2_bridge: String,
    previous_batch_hash: String,
    event_scan_start: String,
    expected_first_parent: String,
    l1_range_start: String,
    l1_range_end: String,
    finalized_anchor: String,
    batch_transaction_hash: String,
    header_hash: String,
    output_root: String,
    batch_number: String,
    l2_start_block: String,
    l2_end_block: String,
    l1_origin_number: String,
    l1_origin_hash: String,
    pre_state_root: String,
    post_state_root: String,
    transactions_root: String,
    transaction_count: String,
    withdrawals_root: String,
    withdrawal_count: String,
    forced_transactions_root: String,
    forced_transaction_count: String,
    compressed_data_hash: String,
    compressed_byte_size: String,
    uncompressed_data_hash: String,
    uncompressed_byte_size: String,
    blob_count: String,
    codec_version: String,
    compression_version: String,
    last_included_deposit_source: Option<SourceResult>,
    checks: VerificationChecks,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SourceResult {
    block_number: String,
    transaction_index: String,
    log_index: String,
    block_hash: String,
    transaction_hash: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct VerificationChecks {
    execution_headers_authenticated: bool,
    finalized_header_chain_authenticated: bool,
    complete_transaction_and_receipt_bodies_authenticated: bool,
    batch_transaction_in_l1_trie: bool,
    blob_kzg_proofs_verified: bool,
    header_v5_decoded: bool,
    codec_v3_decoded: bool,
    zstd_payload_hash_and_size_verified: bool,
    l1_origin_events_complete: bool,
    artifact_roots_match_header: bool,
}

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CliArgs {
    evidence_path: String,
    expected_first_parent: B256,
    finalized_anchor: B256,
}

fn run() -> Result<(), String> {
    let args = parse_cli_args(env::args().skip(1))?;
    let metadata = fs::metadata(&args.evidence_path)
        .map_err(|error| format!("cannot stat evidence: {error}"))?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_EVIDENCE_FILE_BYTES {
        return Err("evidence file has an invalid size".to_owned());
    }
    let raw = fs::read(Path::new(&args.evidence_path))
        .map_err(|error| format!("cannot read evidence: {error}"))?;
    let evidence_hash = hex_b256(keccak256(&raw));
    let bundle: EvidenceBundle =
        serde_json::from_slice(&raw).map_err(|error| format!("invalid evidence JSON: {error}"))?;
    if bundle.schema != EVIDENCE_SCHEMA {
        return Err(format!("unsupported evidence schema {}", bundle.schema));
    }
    if bundle.headers.is_empty() || bundle.headers.len() != bundle.bodies.len() {
        return Err("header/body evidence count mismatch".to_owned());
    }

    let mut headers = Vec::with_capacity(bundle.headers.len());
    for input in &bundle.headers {
        let raw_header = hex_bytes(&input.raw, "header.raw")?;
        let expected_hash = b256(&input.hash, "header.hash")?;
        headers.push(
            verify_execution_header(&raw_header, expected_hash)
                .map_err(|error| format!("execution header verification failed: {error}"))?,
        );
    }
    let first_parent = b256(&bundle.expected_first_parent, "expectedFirstParent")?;
    let finalized_anchor = b256(&bundle.finalized_anchor, "finalizedAnchor")?;
    if first_parent != args.expected_first_parent {
        return Err("evidence first-parent anchor does not match trusted CLI anchor".to_owned());
    }
    if finalized_anchor != args.finalized_anchor {
        return Err("evidence finalized anchor does not match trusted CLI anchor".to_owned());
    }
    let chain = VerifiedHeaderChain::new(headers.clone(), first_parent, finalized_anchor)
        .map_err(|error| format!("finalized header-chain verification failed: {error}"))?;

    let mut bodies: Vec<VerifiedBlockBody> = Vec::with_capacity(bundle.bodies.len());
    for (header, input) in headers.iter().zip(&bundle.bodies) {
        let number = decimal_u64(&input.block_number, "body.blockNumber")?;
        let hash = b256(&input.block_hash, "body.blockHash")?;
        if number != header.number() || hash != header.hash() {
            return Err("body identity does not match authenticated header".to_owned());
        }
        if input.transactions.len() != input.receipts.len() {
            return Err("transaction/receipt count mismatch".to_owned());
        }
        let transactions = input
            .transactions
            .iter()
            .map(|value| hex_bytes(value, "body.transaction"))
            .collect::<Result<Vec<_>, _>>()?;
        let receipts = input
            .receipts
            .iter()
            .map(|value| hex_bytes(value, "body.receipt"))
            .collect::<Result<Vec<_>, _>>()?;
        let transaction_root = ordered_trie_root(&transactions);
        if transaction_root != header.transactions_root() {
            return Err(format!(
                "L1 block {number} transaction root mismatch expected={} actual={}",
                hex_b256(header.transactions_root()),
                hex_b256(transaction_root),
            ));
        }
        let receipt_root = ordered_trie_root(&receipts);
        if receipt_root != header.receipts_root() {
            return Err(format!(
                "L1 block {number} receipt root mismatch expected={} actual={}",
                hex_b256(header.receipts_root()),
                hex_b256(receipt_root),
            ));
        }
        bodies.push(
            verify_complete_block_body(header, &transactions, &receipts).map_err(|error| {
                format!("complete L1 body verification failed at block {number}: {error}")
            })?,
        );
    }
    let l1 = VerifiedL1DataV1::new(chain, bodies)
        .map_err(|error| format!("verified L1 evidence assembly failed: {error}"))?;

    let context = DerivationContextV1 {
        l1_chain_id: decimal_u64(&bundle.context.l1_chain_id, "context.l1ChainId")?,
        l2_chain_id: decimal_u64(&bundle.context.l2_chain_id, "context.l2ChainId")?,
        settlement_contract: address(
            &bundle.context.settlement_contract,
            "context.settlementContract",
        )?,
        l2_bridge: address(&bundle.context.l2_bridge, "context.l2Bridge")?,
        previous_batch_hash: b256(
            &bundle.context.previous_batch_hash,
            "context.previousBatchHash",
        )?,
        previous_deposit_source: bundle
            .context
            .previous_deposit_source
            .as_ref()
            .map(source)
            .transpose()?,
        event_scan_start: decimal_u64(&bundle.context.event_scan_start, "context.eventScanStart")?,
        origin_max_transactions_per_block: decimal_u32(
            &bundle.context.origin_max_transactions_per_block,
            "context.originMaxTransactionsPerBlock",
        )?,
        origin_max_gas_per_block: decimal_u64(
            &bundle.context.origin_max_gas_per_block,
            "context.originMaxGasPerBlock",
        )?,
    };
    let sidecars = bundle
        .sidecars
        .iter()
        .map(sidecar)
        .collect::<Result<Vec<_>, _>>()?;
    let batch_tx_hash = b256(&bundle.batch_transaction_hash, "batchTransactionHash")?;
    let verified = verify_blob_batch_v1(
        &l1,
        &context,
        batch_tx_hash,
        &sidecars,
        &EthereumCkzgVerifier,
    )
    .map_err(|error| format!("L1-first batch derivation failed: {error}"))?;

    let result = VerificationResult {
        schema: RESULT_SCHEMA,
        ok: true,
        evidence_hash,
        l1_chain_id: context.l1_chain_id.to_string(),
        l2_chain_id: context.l2_chain_id.to_string(),
        settlement_contract: format!("{:#x}", context.settlement_contract),
        l2_bridge: format!("{:#x}", context.l2_bridge),
        previous_batch_hash: hex_b256(context.previous_batch_hash),
        event_scan_start: context.event_scan_start.to_string(),
        expected_first_parent: hex_b256(first_parent),
        l1_range_start: headers.first().expect("non-empty").number().to_string(),
        l1_range_end: headers.last().expect("non-empty").number().to_string(),
        finalized_anchor: hex_b256(finalized_anchor),
        batch_transaction_hash: hex_b256(batch_tx_hash),
        header_hash: hex_b256(verified.header.hash()),
        output_root: hex_b256(
            verified
                .header
                .output_root()
                .map_err(|error| format!("output-root calculation failed: {error}"))?,
        ),
        batch_number: verified.header.batch_number.to_string(),
        l2_start_block: verified.header.l2_start_block.to_string(),
        l2_end_block: verified.header.l2_end_block.to_string(),
        l1_origin_number: verified.header.l1_origin_number.to_string(),
        l1_origin_hash: hex_b256(verified.header.l1_origin_hash),
        pre_state_root: hex_b256(verified.header.pre_state_root),
        post_state_root: hex_b256(verified.header.post_state_root),
        transactions_root: hex_b256(verified.header.transactions_root),
        transaction_count: verified.header.transaction_count.to_string(),
        withdrawals_root: hex_b256(verified.header.withdrawals_root),
        withdrawal_count: verified.header.withdrawal_count.to_string(),
        forced_transactions_root: hex_b256(verified.header.forced_transactions_root),
        forced_transaction_count: verified.header.forced_transaction_count.to_string(),
        compressed_data_hash: hex_b256(verified.header.compressed_data_hash),
        compressed_byte_size: verified.header.compressed_byte_size.to_string(),
        uncompressed_data_hash: hex_b256(verified.header.uncompressed_data_hash),
        uncompressed_byte_size: verified.header.uncompressed_byte_size.to_string(),
        blob_count: verified.header.da_blob_count.to_string(),
        codec_version: verified.header.codec_version.to_string(),
        compression_version: verified.header.compression_version.to_string(),
        last_included_deposit_source: verified.last_included_deposit_source.as_ref().map(|value| {
            SourceResult {
                block_number: value.block_number.to_string(),
                transaction_index: value.transaction_index.to_string(),
                log_index: value.log_index.to_string(),
                block_hash: hex_b256(value.block_hash),
                transaction_hash: hex_b256(value.transaction_hash),
            }
        }),
        checks: VerificationChecks {
            execution_headers_authenticated: true,
            finalized_header_chain_authenticated: true,
            complete_transaction_and_receipt_bodies_authenticated: true,
            batch_transaction_in_l1_trie: true,
            blob_kzg_proofs_verified: true,
            header_v5_decoded: true,
            codec_v3_decoded: true,
            zstd_payload_hash_and_size_verified: true,
            l1_origin_events_complete: true,
            artifact_roots_match_header: true,
        },
    };
    println!(
        "{}",
        serde_json::to_string_pretty(&result)
            .map_err(|error| format!("cannot encode verification result: {error}"))?
    );
    Ok(())
}

fn parse_cli_args<I>(arguments: I) -> Result<CliArgs, String>
where
    I: IntoIterator<Item = String>,
{
    let mut values = arguments.into_iter();
    let evidence_path = values.next().ok_or_else(usage)?;
    let mut expected_first_parent = None;
    let mut finalized_anchor = None;
    while let Some(flag) = values.next() {
        let value = values.next().ok_or_else(usage)?;
        match flag.as_str() {
            "--expected-first-parent" => {
                if expected_first_parent.is_some() {
                    return Err("duplicate --expected-first-parent".to_owned());
                }
                expected_first_parent = Some(b256(&value, "--expected-first-parent")?);
            }
            "--finalized-anchor" => {
                if finalized_anchor.is_some() {
                    return Err("duplicate --finalized-anchor".to_owned());
                }
                finalized_anchor = Some(b256(&value, "--finalized-anchor")?);
            }
            _ => return Err(format!("unknown argument {flag}\n{}", usage())),
        }
    }
    Ok(CliArgs {
        evidence_path,
        expected_first_parent: expected_first_parent.ok_or_else(usage)?,
        finalized_anchor: finalized_anchor.ok_or_else(usage)?,
    })
}

fn usage() -> String {
    "usage: teqoin-l1-v5-verifier <evidence.json> --expected-first-parent <bytes32> --finalized-anchor <bytes32>".to_owned()
}

fn sidecar(value: &SidecarJson) -> Result<BlobSidecarV1, String> {
    let blob = fixed::<BLOB_BYTES>(&value.blob, "sidecar.blob")?;
    Ok(BlobSidecarV1 {
        blob: Box::new(blob),
        commitment: fixed::<48>(&value.commitment, "sidecar.commitment")?,
        proof: fixed::<48>(&value.proof, "sidecar.proof")?,
    })
}

fn source(value: &SourceJson) -> Result<teqoin_batch_codec::L1SourcePositionV1, String> {
    Ok(teqoin_batch_codec::L1SourcePositionV1 {
        block_number: decimal_u64(&value.block_number, "source.blockNumber")?,
        transaction_index: decimal_u32(&value.transaction_index, "source.transactionIndex")?,
        log_index: decimal_u32(&value.log_index, "source.logIndex")?,
        block_hash: b256(&value.block_hash, "source.blockHash")?,
        transaction_hash: b256(&value.transaction_hash, "source.transactionHash")?,
    })
}

fn decimal_u64(value: &str, field: &str) -> Result<u64, String> {
    if value.is_empty()
        || value != "0" && value.starts_with('0')
        || !value.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(format!("{field} is not a canonical decimal uint64"));
    }
    value.parse().map_err(|_| format!("{field} exceeds uint64"))
}

fn decimal_u32(value: &str, field: &str) -> Result<u32, String> {
    decimal_u64(value, field)?
        .try_into()
        .map_err(|_| format!("{field} exceeds uint32"))
}

fn address(value: &str, field: &str) -> Result<Address, String> {
    let parsed = value
        .parse::<Address>()
        .map_err(|_| format!("invalid {field}"))?;
    if parsed.is_zero() {
        return Err(format!("{field} cannot be zero"));
    }
    Ok(parsed)
}

fn b256(value: &str, field: &str) -> Result<B256, String> {
    value
        .parse::<B256>()
        .map_err(|_| format!("invalid {field}"))
}

fn fixed<const N: usize>(value: &str, field: &str) -> Result<[u8; N], String> {
    let bytes = hex_bytes(value, field)?;
    bytes
        .try_into()
        .map_err(|_| format!("{field} must be {N} bytes"))
}

fn hex_bytes(value: &str, field: &str) -> Result<Vec<u8>, String> {
    let raw = value
        .strip_prefix("0x")
        .ok_or_else(|| format!("{field} lacks 0x prefix"))?;
    if raw.len() % 2 != 0 {
        return Err(format!("{field} has odd hex length"));
    }
    hex::decode(raw).map_err(|_| format!("{field} is not hexadecimal"))
}

fn hex_b256(value: B256) -> String {
    format!("{value:#x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_decimals_reject_leading_zeroes_and_overflow() {
        assert_eq!(decimal_u64("0", "value").unwrap(), 0);
        assert_eq!(decimal_u64("42", "value").unwrap(), 42);
        assert!(decimal_u64("01", "value").is_err());
        assert!(decimal_u64("-1", "value").is_err());
        assert!(decimal_u64("18446744073709551616", "value").is_err());
    }

    #[test]
    fn fixed_hex_is_length_bounded() {
        assert_eq!(fixed::<2>("0x0102", "fixture").unwrap(), [1, 2]);
        assert!(fixed::<2>("0x01", "fixture").is_err());
        assert!(fixed::<2>("0102", "fixture").is_err());
    }

    #[test]
    fn cli_requires_both_out_of_band_trust_anchors() {
        let hash = format!("0x{}", "11".repeat(32));
        let parsed = parse_cli_args([
            "evidence.json".to_owned(),
            "--expected-first-parent".to_owned(),
            hash.clone(),
            "--finalized-anchor".to_owned(),
            hash.clone(),
        ])
        .unwrap();
        assert_eq!(parsed.evidence_path, "evidence.json");
        assert_eq!(parsed.expected_first_parent, b256(&hash, "hash").unwrap());
        assert!(parse_cli_args(["evidence.json".to_owned()]).is_err());
        assert!(
            parse_cli_args(["evidence.json".to_owned(), "--unknown".to_owned(), hash,]).is_err()
        );
    }
}
