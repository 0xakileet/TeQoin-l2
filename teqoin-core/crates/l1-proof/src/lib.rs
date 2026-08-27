//! Ethereum L1 proof verification used by independent TeQoin derivation.
//!
//! The verifier consumes raw consensus objects rather than trusted RPC-decoded
//! fields. It hashes and decodes an execution header, verifies transaction and
//! receipt inclusion against that header's trie roots, and only then exposes
//! logs to the TeQoin derivation layer. Finality of the supplied anchor remains
//! an explicit caller responsibility (for example, a finalized beacon header).

use std::collections::{HashMap, HashSet};

use alloy_primitives::{Address, B256, U256};
use alloy_rlp::{Header, PayloadView};
use teqoin_merkle::keccak256;
use thiserror::Error;

mod system_config;

pub use system_config::{
    compute_system_config_v4_hash, verify_system_config_v4_snapshot, AuthenticatedSystemConfigV4,
    SystemConfigV4Context, SystemConfigV4Snapshot, CONFIG_ACTIVATIONS_SLOT, CONFIG_SNAPSHOTS_SLOT,
    MAX_CONFIG_ACTIVATIONS,
};

pub const MAX_HEADER_BYTES: usize = 64 * 1024;
pub const MAX_PROOF_NODES: usize = 128;
pub const MAX_PROOF_NODE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_RECEIPT_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_LOGS_PER_RECEIPT: usize = 16_384;
pub const MAX_LOG_DATA_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_BLOBS_PER_TRANSACTION: usize = 6;
pub const MAX_TRANSACTIONS_PER_BLOCK: usize = 100_000;
pub const MAX_BLOCK_BODY_BYTES: usize = 256 * 1024 * 1024;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum L1ProofError {
    #[error("invalid RLP: {0}")]
    InvalidRlp(String),
    #[error("invalid execution header: {0}")]
    InvalidHeader(&'static str),
    #[error("execution header hash mismatch")]
    HeaderHashMismatch,
    #[error("execution header chain is not contiguous")]
    HeaderChainGap,
    #[error("finality anchor mismatch")]
    FinalityAnchorMismatch,
    #[error("invalid Merkle Patricia proof: {0}")]
    InvalidTrieProof(&'static str),
    #[error("trie value mismatch")]
    TrieValueMismatch,
    #[error("invalid receipt: {0}")]
    InvalidReceipt(&'static str),
    #[error("invalid transaction: {0}")]
    InvalidTransaction(&'static str),
    #[error("transaction and receipt types differ")]
    TransactionReceiptTypeMismatch,
    #[error("complete block body does not match the execution header")]
    BlockBodyRootMismatch,
    #[error("invalid complete block body: {0}")]
    InvalidBlockBody(&'static str),
    #[error("invalid SystemConfig V4 proof: {0}")]
    InvalidSystemConfig(&'static str),
    #[error("SystemConfig V4 hash mismatch")]
    SystemConfigHashMismatch,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedExecutionHeader {
    raw: Vec<u8>,
    hash: B256,
    parent_hash: B256,
    state_root: B256,
    transactions_root: B256,
    receipts_root: B256,
    number: u64,
    gas_limit: u64,
    timestamp: u64,
    prev_randao: B256,
    parent_beacon_block_root: Option<B256>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedHeaderChain {
    headers: Vec<VerifiedExecutionHeader>,
    finalized_anchor: B256,
}

impl VerifiedHeaderChain {
    pub fn new(
        headers: Vec<VerifiedExecutionHeader>,
        expected_first_parent: B256,
        finalized_anchor: B256,
    ) -> Result<Self, L1ProofError> {
        verify_header_chain(&headers, expected_first_parent, finalized_anchor)?;
        Ok(Self {
            headers,
            finalized_anchor,
        })
    }

    pub fn headers(&self) -> &[VerifiedExecutionHeader] {
        &self.headers
    }

    pub fn finalized_anchor(&self) -> B256 {
        self.finalized_anchor
    }

    pub fn contains(&self, number: u64, hash: B256) -> bool {
        self.headers
            .binary_search_by_key(&number, VerifiedExecutionHeader::number)
            .is_ok_and(|index| self.headers[index].hash == hash)
    }

    pub fn last(&self) -> &VerifiedExecutionHeader {
        // Construction rejects empty chains.
        self.headers.last().expect("verified chain is non-empty")
    }
}

impl VerifiedExecutionHeader {
    pub fn raw(&self) -> &[u8] {
        &self.raw
    }

    pub fn hash(&self) -> B256 {
        self.hash
    }

    pub fn parent_hash(&self) -> B256 {
        self.parent_hash
    }

    pub fn transactions_root(&self) -> B256 {
        self.transactions_root
    }

    pub fn state_root(&self) -> B256 {
        self.state_root
    }

    pub fn receipts_root(&self) -> B256 {
        self.receipts_root
    }

    pub fn number(&self) -> u64 {
        self.number
    }

    pub fn gas_limit(&self) -> u64 {
        self.gas_limit
    }

    pub fn timestamp(&self) -> u64 {
        self.timestamp
    }

    pub fn prev_randao(&self) -> B256 {
        self.prev_randao
    }

    pub fn parent_beacon_block_root(&self) -> Option<B256> {
        self.parent_beacon_block_root
    }
}

/// One EIP-1186 storage proof. The RPC-reported value is not trusted: it is
/// converted to canonical storage-trie RLP and checked against `proof`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Eip1186StorageProof {
    pub slot: U256,
    pub value: U256,
    pub proof: Vec<Vec<u8>>,
}

/// EIP-1186 account/storage evidence anchored to a verified execution header.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Eip1186AccountProof {
    pub address: Address,
    pub nonce: u64,
    pub balance: U256,
    pub storage_root: B256,
    pub code_hash: B256,
    pub account_proof: Vec<Vec<u8>>,
    pub storage_proofs: Vec<Eip1186StorageProof>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedEip1186Account {
    address: Address,
    nonce: u64,
    balance: U256,
    storage_root: B256,
    code_hash: B256,
    storage: HashMap<U256, U256>,
}

impl VerifiedEip1186Account {
    pub fn address(&self) -> Address {
        self.address
    }

    pub fn nonce(&self) -> u64 {
        self.nonce
    }

    pub fn balance(&self) -> U256 {
        self.balance
    }

    pub fn storage_root(&self) -> B256 {
        self.storage_root
    }

    pub fn code_hash(&self) -> B256 {
        self.code_hash
    }

    pub fn storage_value(&self, slot: U256) -> Option<U256> {
        self.storage.get(&slot).copied()
    }

    pub fn proven_storage_len(&self) -> usize {
        self.storage.len()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedLog {
    pub address: Address,
    pub topics: Vec<B256>,
    pub data: Vec<u8>,
}

type DecodedReceipt = (Option<u8>, Option<bool>, Vec<VerifiedLog>);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedTransactionReceipt {
    block_number: u64,
    block_hash: B256,
    transaction_index: u64,
    transaction_hash: B256,
    transaction: Vec<u8>,
    receipt: Vec<u8>,
    success: Option<bool>,
    logs: Vec<VerifiedLog>,
}

impl VerifiedTransactionReceipt {
    pub fn block_number(&self) -> u64 {
        self.block_number
    }

    pub fn block_hash(&self) -> B256 {
        self.block_hash
    }

    pub fn transaction_index(&self) -> u64 {
        self.transaction_index
    }

    pub fn transaction_hash(&self) -> B256 {
        self.transaction_hash
    }

    pub fn transaction(&self) -> &[u8] {
        &self.transaction
    }

    pub fn receipt(&self) -> &[u8] {
        &self.receipt
    }

    pub fn success(&self) -> Option<bool> {
        self.success
    }

    pub fn logs(&self) -> &[VerifiedLog] {
        &self.logs
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobTransactionV1 {
    pub chain_id: u64,
    pub to: Address,
    pub input: Vec<u8>,
    pub blob_versioned_hashes: Vec<B256>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedBlockBody {
    block_number: u64,
    block_hash: B256,
    transactions: Vec<VerifiedTransactionReceipt>,
}

impl VerifiedBlockBody {
    pub fn block_number(&self) -> u64 {
        self.block_number
    }

    pub fn block_hash(&self) -> B256 {
        self.block_hash
    }

    pub fn transactions(&self) -> &[VerifiedTransactionReceipt] {
        &self.transactions
    }
}

pub fn verify_execution_header(
    raw: &[u8],
    expected_hash: B256,
) -> Result<VerifiedExecutionHeader, L1ProofError> {
    if raw.is_empty() || raw.len() > MAX_HEADER_BYTES {
        return Err(L1ProofError::InvalidHeader("invalid encoded size"));
    }
    let hash = keccak256(raw);
    if hash != expected_hash {
        return Err(L1ProofError::HeaderHashMismatch);
    }
    let fields = list_items(raw)?;
    // Frontier has 15 fields; newer forks append fields without changing the
    // positions of parentHash, txRoot, receiptsRoot, number, or timestamp.
    if fields.len() < 15 || fields.len() > 32 {
        return Err(L1ProofError::InvalidHeader("unexpected field count"));
    }
    let parent_hash = b256_item(fields[0])?;
    let state_root = b256_item(fields[3])?;
    let transactions_root = b256_item(fields[4])?;
    let receipts_root = b256_item(fields[5])?;
    let number = u64_item(fields[8])?;
    let gas_limit = u64_item(fields[9])?;
    let timestamp = u64_item(fields[11])?;
    let prev_randao = b256_item(fields[13])?;
    let parent_beacon_block_root = if fields.len() >= 20 {
        Some(b256_item(fields[19])?)
    } else {
        None
    };
    if parent_hash.is_zero()
        || state_root.is_zero()
        || transactions_root.is_zero()
        || receipts_root.is_zero()
    {
        return Err(L1ProofError::InvalidHeader("zero consensus root"));
    }
    Ok(VerifiedExecutionHeader {
        raw: raw.to_vec(),
        hash,
        parent_hash,
        state_root,
        transactions_root,
        receipts_root,
        number,
        gas_limit,
        timestamp,
        prev_randao,
        parent_beacon_block_root,
    })
}

/// Verify an EIP-1186 account and every requested storage value against the
/// state root in an already hash-verified L1 execution header.
pub fn verify_eip1186_account(
    header: &VerifiedExecutionHeader,
    proof: &Eip1186AccountProof,
) -> Result<VerifiedEip1186Account, L1ProofError> {
    if proof.storage_root.is_zero() || proof.code_hash.is_zero() {
        return Err(L1ProofError::InvalidTrieProof(
            "zero account storage root or code hash",
        ));
    }
    let account_value = encode_account_value(
        proof.nonce,
        proof.balance,
        proof.storage_root,
        proof.code_hash,
    );
    let account_key = keccak256(proof.address.as_slice());
    verify_mpt_inclusion(
        header.state_root,
        account_key.as_slice(),
        &account_value,
        &proof.account_proof,
    )?;

    let mut storage = HashMap::with_capacity(proof.storage_proofs.len());
    for item in &proof.storage_proofs {
        if item.value.is_zero() {
            return Err(L1ProofError::InvalidTrieProof(
                "zero storage values require an explicit exclusion proof",
            ));
        }
        if storage.contains_key(&item.slot) {
            return Err(L1ProofError::InvalidTrieProof("duplicate storage slot"));
        }
        let slot_key = keccak256(&item.slot.to_be_bytes::<32>());
        let encoded_value = rlp_string(&minimal_u256_bytes(item.value));
        verify_mpt_inclusion(
            proof.storage_root,
            slot_key.as_slice(),
            &encoded_value,
            &item.proof,
        )?;
        storage.insert(item.slot, item.value);
    }
    Ok(VerifiedEip1186Account {
        address: proof.address,
        nonce: proof.nonce,
        balance: proof.balance,
        storage_root: proof.storage_root,
        code_hash: proof.code_hash,
        storage,
    })
}

/// Verify an ordered execution-header segment against an externally obtained
/// finalized anchor. The first parent is also pinned so callers cannot present
/// a valid but unrelated fork segment ending at a different trust boundary.
pub fn verify_header_chain(
    headers: &[VerifiedExecutionHeader],
    expected_first_parent: B256,
    finalized_anchor: B256,
) -> Result<(), L1ProofError> {
    let Some(first) = headers.first() else {
        return Err(L1ProofError::HeaderChainGap);
    };
    if first.parent_hash != expected_first_parent {
        return Err(L1ProofError::HeaderChainGap);
    }
    for pair in headers.windows(2) {
        if pair[1].parent_hash != pair[0].hash || pair[1].number != pair[0].number + 1 {
            return Err(L1ProofError::HeaderChainGap);
        }
    }
    if headers.last().map(|header| header.hash) != Some(finalized_anchor) {
        return Err(L1ProofError::FinalityAnchorMismatch);
    }
    Ok(())
}

pub fn verify_transaction_receipt(
    header: &VerifiedExecutionHeader,
    transaction_index: u64,
    transaction: &[u8],
    transaction_proof: &[Vec<u8>],
    receipt: &[u8],
    receipt_proof: &[Vec<u8>],
) -> Result<VerifiedTransactionReceipt, L1ProofError> {
    if transaction.is_empty() {
        return Err(L1ProofError::InvalidTransaction("empty transaction"));
    }
    if receipt.is_empty() || receipt.len() > MAX_RECEIPT_BYTES {
        return Err(L1ProofError::InvalidReceipt("invalid encoded size"));
    }
    let key = alloy_rlp::encode(transaction_index);
    verify_mpt_inclusion(
        header.transactions_root,
        &key,
        transaction,
        transaction_proof,
    )?;
    verify_mpt_inclusion(header.receipts_root, &key, receipt, receipt_proof)?;

    let transaction_type = envelope_type(transaction)?;
    let (receipt_type, success, logs) = decode_receipt(receipt)?;
    if transaction_type != receipt_type {
        return Err(L1ProofError::TransactionReceiptTypeMismatch);
    }
    Ok(VerifiedTransactionReceipt {
        block_number: header.number,
        block_hash: header.hash,
        transaction_index,
        transaction_hash: keccak256(transaction),
        transaction: transaction.to_vec(),
        receipt: receipt.to_vec(),
        success,
        logs,
    })
}

/// Recompute both ordered Ethereum tries from a complete raw block body.
///
/// This is the derivation path's completeness proof: unlike independent log
/// proofs, a body whose roots match cannot silently omit a receipt containing a
/// TeQoin deposit or forced-call event.
pub fn verify_complete_block_body(
    header: &VerifiedExecutionHeader,
    transactions: &[Vec<u8>],
    receipts: &[Vec<u8>],
) -> Result<VerifiedBlockBody, L1ProofError> {
    if transactions.len() != receipts.len() || transactions.len() > MAX_TRANSACTIONS_PER_BLOCK {
        return Err(L1ProofError::InvalidBlockBody(
            "count mismatch or limit exceeded",
        ));
    }
    let total_bytes = transactions
        .iter()
        .chain(receipts.iter())
        .try_fold(0usize, |total, item| total.checked_add(item.len()))
        .ok_or(L1ProofError::InvalidBlockBody("encoded size overflow"))?;
    if total_bytes > MAX_BLOCK_BODY_BYTES {
        return Err(L1ProofError::InvalidBlockBody(
            "encoded size limit exceeded",
        ));
    }
    if ordered_trie_root(transactions) != header.transactions_root
        || ordered_trie_root(receipts) != header.receipts_root
    {
        return Err(L1ProofError::BlockBodyRootMismatch);
    }

    let mut verified = Vec::with_capacity(transactions.len());
    for (index, (transaction, receipt)) in transactions.iter().zip(receipts).enumerate() {
        if transaction.is_empty() || receipt.is_empty() || receipt.len() > MAX_RECEIPT_BYTES {
            return Err(L1ProofError::InvalidBlockBody("empty or oversized item"));
        }
        let transaction_type = envelope_type(transaction)?;
        let (receipt_type, success, logs) = decode_receipt(receipt)?;
        if transaction_type != receipt_type {
            return Err(L1ProofError::TransactionReceiptTypeMismatch);
        }
        verified.push(VerifiedTransactionReceipt {
            block_number: header.number,
            block_hash: header.hash,
            transaction_index: index as u64,
            transaction_hash: keccak256(transaction),
            transaction: transaction.clone(),
            receipt: receipt.clone(),
            success,
            logs,
        });
    }
    Ok(VerifiedBlockBody {
        block_number: header.number,
        block_hash: header.hash,
        transactions: verified,
    })
}

/// Compute Ethereum's ordered hexary Patricia-trie root for transaction or
/// receipt values. Keys are `rlp(index)` exactly as specified by DeriveSha.
pub fn ordered_trie_root(values: &[Vec<u8>]) -> B256 {
    if values.is_empty() {
        return keccak256(&[0x80]);
    }
    let entries: Vec<TrieEntry> = values
        .iter()
        .enumerate()
        .map(|(index, value)| TrieEntry {
            key: bytes_to_nibbles(&alloy_rlp::encode(index as u64)),
            value: value.clone(),
        })
        .collect();
    let references: Vec<&TrieEntry> = entries.iter().collect();
    keccak256(&encode_trie_node(&references, 0))
}

pub fn decode_blob_transaction(transaction: &[u8]) -> Result<BlobTransactionV1, L1ProofError> {
    if transaction.first().copied() != Some(3) {
        return Err(L1ProofError::InvalidTransaction(
            "not an EIP-4844 type-3 transaction",
        ));
    }
    let fields = list_items(&transaction[1..])?;
    if fields.len() != 14 {
        return Err(L1ProofError::InvalidTransaction(
            "unexpected type-3 field count",
        ));
    }
    let chain_id = u64_item(fields[0])?;
    let to = address_item(fields[5])?;
    let input = bytes_item(fields[7])?.to_vec();
    // Access list and blob hashes must be lists even though signature validity
    // is inherited from transaction-trie inclusion in a consensus-valid block.
    let _access_list = list_items(fields[8])?;
    let blob_items = list_items(fields[10])?;
    if blob_items.is_empty() || blob_items.len() > MAX_BLOBS_PER_TRANSACTION {
        return Err(L1ProofError::InvalidTransaction("invalid blob hash count"));
    }
    let mut blob_versioned_hashes = Vec::with_capacity(blob_items.len());
    for item in blob_items {
        let hash = b256_item(item)?;
        if hash.as_slice()[0] != 1 {
            return Err(L1ProofError::InvalidTransaction(
                "invalid blob versioned hash",
            ));
        }
        blob_versioned_hashes.push(hash);
    }
    if chain_id == 0 || to.is_zero() {
        return Err(L1ProofError::InvalidTransaction(
            "zero chain or destination",
        ));
    }
    Ok(BlobTransactionV1 {
        chain_id,
        to,
        input,
        blob_versioned_hashes,
    })
}

/// Verify an inclusion proof in Ethereum's hexary Merkle Patricia trie.
/// `key` is the already RLP-encoded transaction/receipt index.
pub fn verify_mpt_inclusion(
    root: B256,
    key: &[u8],
    expected_value: &[u8],
    proof: &[Vec<u8>],
) -> Result<(), L1ProofError> {
    if root.is_zero() || proof.is_empty() || proof.len() > MAX_PROOF_NODES {
        return Err(L1ProofError::InvalidTrieProof(
            "invalid root or proof length",
        ));
    }
    let mut by_hash = HashMap::with_capacity(proof.len());
    for node in proof {
        if node.is_empty() || node.len() > MAX_PROOF_NODE_BYTES {
            return Err(L1ProofError::InvalidTrieProof("invalid proof node size"));
        }
        let node_hash = keccak256(node);
        if by_hash.insert(node_hash, node.as_slice()).is_some() {
            return Err(L1ProofError::InvalidTrieProof("duplicate proof node"));
        }
    }

    let key_nibbles = bytes_to_nibbles(key);
    let mut remaining = key_nibbles.as_slice();
    let mut reference = NodeReference::Hash(root);
    let mut consumed = HashSet::new();

    for _ in 0..MAX_PROOF_NODES {
        let raw = match &reference {
            NodeReference::Hash(hash) => {
                let raw = by_hash
                    .get(hash)
                    .copied()
                    .ok_or(L1ProofError::InvalidTrieProof("missing referenced node"))?;
                consumed.insert(*hash);
                raw
            }
            NodeReference::Inline(raw) => raw.as_slice(),
        };
        let items = list_items(raw)?;
        match items.len() {
            17 => {
                if remaining.is_empty() {
                    if bytes_item(items[16])? != expected_value {
                        return Err(L1ProofError::TrieValueMismatch);
                    }
                    if consumed.len() != by_hash.len() {
                        return Err(L1ProofError::InvalidTrieProof("unused proof node"));
                    }
                    return Ok(());
                }
                let nibble = remaining[0] as usize;
                remaining = &remaining[1..];
                reference = child_reference(items[nibble])?;
            }
            2 => {
                let (leaf, path) = compact_path(bytes_item(items[0])?)?;
                if !remaining.starts_with(&path) {
                    return Err(L1ProofError::InvalidTrieProof("compact path mismatch"));
                }
                remaining = &remaining[path.len()..];
                if leaf {
                    if !remaining.is_empty() {
                        return Err(L1ProofError::InvalidTrieProof("leaf does not consume key"));
                    }
                    if bytes_item(items[1])? != expected_value {
                        return Err(L1ProofError::TrieValueMismatch);
                    }
                    if consumed.len() != by_hash.len() {
                        return Err(L1ProofError::InvalidTrieProof("unused proof node"));
                    }
                    return Ok(());
                }
                reference = child_reference(items[1])?;
            }
            _ => return Err(L1ProofError::InvalidTrieProof("invalid node arity")),
        }
    }
    Err(L1ProofError::InvalidTrieProof("proof depth exceeded"))
}

fn decode_receipt(receipt: &[u8]) -> Result<DecodedReceipt, L1ProofError> {
    let (receipt_type, payload) = if receipt[0] <= 0x7f {
        if receipt[0] == 0 || receipt[0] > 4 || receipt.len() == 1 {
            return Err(L1ProofError::InvalidReceipt("unsupported typed envelope"));
        }
        (Some(receipt[0]), &receipt[1..])
    } else {
        (None, receipt)
    };
    let fields = list_items(payload)?;
    if fields.len() != 4 {
        return Err(L1ProofError::InvalidReceipt("unexpected field count"));
    }
    let status_or_root = bytes_item(fields[0])?;
    let success = match status_or_root {
        [] => Some(false),
        [1] => Some(true),
        value if value.len() == 32 => None,
        _ => return Err(L1ProofError::InvalidReceipt("invalid status or state root")),
    };
    let _cumulative_gas = bytes_item(fields[1])?;
    if bytes_item(fields[2])?.len() != 256 {
        return Err(L1ProofError::InvalidReceipt("invalid logs bloom"));
    }
    let log_items = list_items(fields[3])?;
    if log_items.len() > MAX_LOGS_PER_RECEIPT {
        return Err(L1ProofError::InvalidReceipt("too many logs"));
    }
    let mut logs = Vec::with_capacity(log_items.len());
    for raw_log in log_items {
        let log = list_items(raw_log)?;
        if log.len() != 3 {
            return Err(L1ProofError::InvalidReceipt("invalid log field count"));
        }
        let address = address_item(log[0])?;
        let topic_items = list_items(log[1])?;
        if topic_items.len() > 4 {
            return Err(L1ProofError::InvalidReceipt("too many log topics"));
        }
        let mut topics = Vec::with_capacity(topic_items.len());
        for topic in topic_items {
            topics.push(b256_item(topic)?);
        }
        let data = bytes_item(log[2])?;
        if data.len() > MAX_LOG_DATA_BYTES {
            return Err(L1ProofError::InvalidReceipt("log data too large"));
        }
        logs.push(VerifiedLog {
            address,
            topics,
            data: data.to_vec(),
        });
    }
    Ok((receipt_type, success, logs))
}

fn envelope_type(encoded: &[u8]) -> Result<Option<u8>, L1ProofError> {
    match encoded[0] {
        0xc0..=0xff => Ok(None),
        1..=4 => Ok(Some(encoded[0])),
        _ => Err(L1ProofError::InvalidTransaction(
            "unsupported transaction envelope",
        )),
    }
}

enum NodeReference {
    Hash(B256),
    Inline(Vec<u8>),
}

fn child_reference(raw: &[u8]) -> Result<NodeReference, L1ProofError> {
    match raw_item(raw)? {
        PayloadView::String(bytes) => {
            if bytes.len() != 32 {
                return Err(L1ProofError::InvalidTrieProof(
                    "invalid hashed child reference",
                ));
            }
            Ok(NodeReference::Hash(B256::from_slice(bytes)))
        }
        PayloadView::List(_) => {
            if raw.len() >= 32 {
                return Err(L1ProofError::InvalidTrieProof("oversized inline child"));
            }
            Ok(NodeReference::Inline(raw.to_vec()))
        }
    }
}

fn compact_path(encoded: &[u8]) -> Result<(bool, Vec<u8>), L1ProofError> {
    if encoded.is_empty() {
        return Err(L1ProofError::InvalidTrieProof("empty compact path"));
    }
    let nibbles = bytes_to_nibbles(encoded);
    let flag = nibbles[0];
    if flag > 3 {
        return Err(L1ProofError::InvalidTrieProof("invalid compact-path flag"));
    }
    let odd = flag & 1 == 1;
    let leaf = flag & 2 == 2;
    if !odd && nibbles.get(1).copied() != Some(0) {
        return Err(L1ProofError::InvalidTrieProof(
            "invalid compact-path padding",
        ));
    }
    let offset = if odd { 1 } else { 2 };
    Ok((leaf, nibbles[offset..].to_vec()))
}

fn bytes_to_nibbles(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(byte >> 4);
        out.push(byte & 0x0f);
    }
    out
}

fn raw_item(raw: &[u8]) -> Result<PayloadView<'_>, L1ProofError> {
    let mut remaining = raw;
    let item = Header::decode_raw(&mut remaining)
        .map_err(|error| L1ProofError::InvalidRlp(error.to_string()))?;
    if !remaining.is_empty() {
        return Err(L1ProofError::InvalidRlp("trailing bytes".into()));
    }
    Ok(item)
}

fn list_items(raw: &[u8]) -> Result<Vec<&[u8]>, L1ProofError> {
    match raw_item(raw)? {
        PayloadView::List(items) => Ok(items),
        PayloadView::String(_) => Err(L1ProofError::InvalidRlp("expected list".into())),
    }
}

fn bytes_item(raw: &[u8]) -> Result<&[u8], L1ProofError> {
    match raw_item(raw)? {
        PayloadView::String(bytes) => Ok(bytes),
        PayloadView::List(_) => Err(L1ProofError::InvalidRlp("expected byte string".into())),
    }
}

fn b256_item(raw: &[u8]) -> Result<B256, L1ProofError> {
    let bytes = bytes_item(raw)?;
    if bytes.len() != 32 {
        return Err(L1ProofError::InvalidRlp("expected bytes32".into()));
    }
    Ok(B256::from_slice(bytes))
}

fn address_item(raw: &[u8]) -> Result<Address, L1ProofError> {
    let bytes = bytes_item(raw)?;
    if bytes.len() != 20 {
        return Err(L1ProofError::InvalidRlp("expected address".into()));
    }
    Ok(Address::from_slice(bytes))
}

fn u64_item(raw: &[u8]) -> Result<u64, L1ProofError> {
    let bytes = bytes_item(raw)?;
    if bytes.len() > 8 || (!bytes.is_empty() && bytes[0] == 0) {
        return Err(L1ProofError::InvalidRlp("invalid u64".into()));
    }
    let mut padded = [0u8; 8];
    padded[8 - bytes.len()..].copy_from_slice(bytes);
    Ok(u64::from_be_bytes(padded))
}

struct TrieEntry {
    key: Vec<u8>,
    value: Vec<u8>,
}

fn encode_trie_node(entries: &[&TrieEntry], depth: usize) -> Vec<u8> {
    debug_assert!(!entries.is_empty());
    if entries.len() == 1 {
        let entry = entries[0];
        return rlp_list_raw(&[
            rlp_string(&compact_encode(&entry.key[depth..], true)),
            rlp_string(&entry.value),
        ]);
    }

    let minimum_length = entries
        .iter()
        .map(|entry| entry.key.len())
        .min()
        .expect("non-empty entries");
    let mut common = 0usize;
    while depth + common < minimum_length {
        let nibble = entries[0].key[depth + common];
        if entries
            .iter()
            .any(|entry| entry.key[depth + common] != nibble)
        {
            break;
        }
        common += 1;
    }
    if common != 0 {
        let child = encode_trie_node(entries, depth + common);
        return rlp_list_raw(&[
            rlp_string(&compact_encode(
                &entries[0].key[depth..depth + common],
                false,
            )),
            trie_child_reference(&child),
        ]);
    }

    let mut groups: Vec<Vec<&TrieEntry>> = (0..16).map(|_| Vec::new()).collect();
    let mut branch_value: Option<&[u8]> = None;
    for entry in entries {
        if entry.key.len() == depth {
            branch_value = Some(&entry.value);
        } else {
            groups[entry.key[depth] as usize].push(entry);
        }
    }
    let mut items = Vec::with_capacity(17);
    for group in groups {
        if group.is_empty() {
            items.push(rlp_string(&[]));
        } else {
            let child = encode_trie_node(&group, depth + 1);
            items.push(trie_child_reference(&child));
        }
    }
    items.push(rlp_string(branch_value.unwrap_or_default()));
    rlp_list_raw(&items)
}

fn compact_encode(path: &[u8], leaf: bool) -> Vec<u8> {
    let odd = path.len() % 2 == 1;
    let flag = u8::from(leaf) * 2 + u8::from(odd);
    let mut out = Vec::with_capacity(1 + path.len() / 2);
    let mut index = 0usize;
    if odd {
        out.push((flag << 4) | path[0]);
        index = 1;
    } else {
        out.push(flag << 4);
    }
    while index < path.len() {
        out.push((path[index] << 4) | path[index + 1]);
        index += 2;
    }
    out
}

fn trie_child_reference(encoded_child: &[u8]) -> Vec<u8> {
    if encoded_child.len() < 32 {
        encoded_child.to_vec()
    } else {
        rlp_string(keccak256(encoded_child).as_slice())
    }
}

fn rlp_string(value: &[u8]) -> Vec<u8> {
    // Canonical RLP encodes a single byte below 0x80 as the byte itself. The
    // generic Header helper only emits length prefixes, so this case must be
    // handled explicitly (notably for one-nibble compact trie paths).
    if matches!(value, [byte] if *byte < 0x80) {
        return value.to_vec();
    }
    let mut out = Vec::new();
    Header {
        list: false,
        payload_length: value.len(),
    }
    .encode(&mut out);
    out.extend_from_slice(value);
    out
}

fn rlp_list_raw(items: &[Vec<u8>]) -> Vec<u8> {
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

fn encode_account_value(nonce: u64, balance: U256, storage_root: B256, code_hash: B256) -> Vec<u8> {
    rlp_list_raw(&[
        rlp_string(&minimal_u64_bytes(nonce)),
        rlp_string(&minimal_u256_bytes(balance)),
        rlp_string(storage_root.as_slice()),
        rlp_string(code_hash.as_slice()),
    ])
}

fn minimal_u64_bytes(value: u64) -> Vec<u8> {
    if value == 0 {
        return Vec::new();
    }
    let bytes = value.to_be_bytes();
    bytes[bytes
        .iter()
        .position(|byte| *byte != 0)
        .unwrap_or(bytes.len())..]
        .to_vec()
}

fn minimal_u256_bytes(value: U256) -> Vec<u8> {
    if value.is_zero() {
        return Vec::new();
    }
    let bytes = value.to_be_bytes::<32>();
    bytes[bytes
        .iter()
        .position(|byte| *byte != 0)
        .unwrap_or(bytes.len())..]
        .to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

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

    fn single_leaf_proof_for_key(key: &[u8], value: &[u8]) -> (B256, Vec<Vec<u8>>) {
        let nibbles = bytes_to_nibbles(key);
        assert_eq!(nibbles.len() % 2, 0);
        let mut compact = Vec::with_capacity(1 + nibbles.len() / 2);
        compact.push(0x20);
        for pair in nibbles.chunks(2) {
            compact.push((pair[0] << 4) | pair[1]);
        }
        let node = rlp_list(&[rlp_string(&compact), rlp_string(value)]);
        (keccak256(&node), vec![node])
    }

    fn single_leaf_proof(index: u64, value: &[u8]) -> (B256, Vec<Vec<u8>>) {
        single_leaf_proof_for_key(&alloy_rlp::encode(index), value)
    }

    fn type_three_transaction(to: Address, input: &[u8], blob_hash: B256) -> Vec<u8> {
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
            rlp_list(&[rlp_bytes(blob_hash.as_slice())]),
            rlp_u64(0),
            rlp_u64(1),
            rlp_u64(2),
        ];
        let mut out = vec![3];
        out.extend_from_slice(&rlp_list(&fields));
        out
    }

    fn receipt(address: Address, topic: B256, data: &[u8]) -> Vec<u8> {
        let log = rlp_list(&[
            rlp_bytes(address.as_slice()),
            rlp_list(&[rlp_bytes(topic.as_slice())]),
            rlp_bytes(data),
        ]);
        let payload = rlp_list(&[
            rlp_u64(1),
            rlp_u64(21_000),
            rlp_bytes(&[0u8; 256]),
            rlp_list(&[log]),
        ]);
        let mut out = vec![3];
        out.extend_from_slice(&payload);
        out
    }

    fn header(transaction_root: B256, receipts_root: B256, number: u64) -> Vec<u8> {
        header_with_state_root(
            transaction_root,
            receipts_root,
            number,
            B256::from([1u8; 32]),
        )
    }

    fn header_with_state_root(
        transaction_root: B256,
        receipts_root: B256,
        number: u64,
        state_root: B256,
    ) -> Vec<u8> {
        let mut fields = vec![rlp_bytes(B256::from([1u8; 32]).as_slice()); 20];
        fields[3] = rlp_bytes(state_root.as_slice());
        fields[4] = rlp_bytes(transaction_root.as_slice());
        fields[5] = rlp_bytes(receipts_root.as_slice());
        fields[8] = rlp_u64(number);
        fields[9] = rlp_u64(30_000_000);
        fields[11] = rlp_u64(1_700_000_000);
        rlp_list(&fields)
    }

    #[test]
    fn verifies_eip1186_account_and_storage_against_header_state_root() {
        let address = Address::from([0x44; 20]);
        let slot = U256::from(12);
        let value = U256::from(7);
        let storage_value = rlp_string(&minimal_u256_bytes(value));
        let storage_key = keccak256(&slot.to_be_bytes::<32>());
        let (storage_root, storage_proof) =
            single_leaf_proof_for_key(storage_key.as_slice(), &storage_value);
        let code_hash = B256::from([0x55; 32]);
        let account_value = encode_account_value(3, U256::from(9), storage_root, code_hash);
        let account_key = keccak256(address.as_slice());
        let (state_root, account_proof) =
            single_leaf_proof_for_key(account_key.as_slice(), &account_value);
        let raw = header_with_state_root(B256::from([2; 32]), B256::from([3; 32]), 100, state_root);
        let header = verify_execution_header(&raw, keccak256(&raw)).unwrap();
        let proof = Eip1186AccountProof {
            address,
            nonce: 3,
            balance: U256::from(9),
            storage_root,
            code_hash,
            account_proof,
            storage_proofs: vec![Eip1186StorageProof {
                slot,
                value,
                proof: storage_proof,
            }],
        };

        let verified = verify_eip1186_account(&header, &proof).unwrap();
        assert_eq!(verified.address(), address);
        assert_eq!(verified.storage_value(slot), Some(value));

        let mut tampered = proof.clone();
        tampered.storage_proofs[0].value = U256::from(8);
        assert_eq!(
            verify_eip1186_account(&header, &tampered),
            Err(L1ProofError::TrieValueMismatch)
        );

        let mut wrong_account = proof;
        wrong_account.address = Address::from([0x45; 20]);
        assert!(verify_eip1186_account(&header, &wrong_account).is_err());
    }

    #[test]
    fn verifies_single_leaf_mpt_and_rejects_wrong_value() {
        let value = b"authenticated";
        let (root, proof) = single_leaf_proof(0, value);
        assert_eq!(ordered_trie_root(&[value.to_vec()]), root);
        assert!(verify_mpt_inclusion(root, &alloy_rlp::encode(0u64), value, &proof).is_ok());
        assert_eq!(
            verify_mpt_inclusion(root, &alloy_rlp::encode(0u64), b"tampered", &proof),
            Err(L1ProofError::TrieValueMismatch)
        );
    }

    #[test]
    fn ordered_trie_roots_match_alloy_for_multi_entry_boundaries() {
        for count in [0usize, 1, 2, 3, 15, 16, 17, 127, 128, 129, 255, 256, 257] {
            let values: Vec<Vec<u8>> = (0..count)
                .map(|index| {
                    let mut value = vec![0x03, (index & 0xff) as u8];
                    value.extend_from_slice(keccak256(&index.to_be_bytes()).as_slice());
                    value
                })
                .collect();
            let expected = alloy_trie::root::ordered_trie_root_encoded(&values);
            assert_eq!(
                ordered_trie_root(&values).as_slice(),
                expected.as_slice(),
                "ordered trie mismatch for {count} values"
            );
        }
    }

    #[test]
    fn rejects_unused_and_duplicate_proof_nodes() {
        let (root, mut proof) = single_leaf_proof(0, b"value");
        proof.push(rlp_list(&[rlp_bytes(&[0x20]), rlp_bytes(b"other")]));
        assert_eq!(
            verify_mpt_inclusion(root, &alloy_rlp::encode(0u64), b"value", &proof),
            Err(L1ProofError::InvalidTrieProof("unused proof node"))
        );
        let (_, mut duplicate) = single_leaf_proof(0, b"value");
        duplicate.push(duplicate[0].clone());
        assert_eq!(
            verify_mpt_inclusion(root, &alloy_rlp::encode(0u64), b"value", &duplicate),
            Err(L1ProofError::InvalidTrieProof("duplicate proof node"))
        );
    }

    #[test]
    fn verifies_header_transaction_receipt_and_blob_fields() {
        let settlement = Address::from([0x11u8; 20]);
        let blob_hash = B256::from([1u8; 32]);
        let transaction = type_three_transaction(settlement, b"batch-calldata", blob_hash);
        let receipt = receipt(settlement, B256::from([0x22u8; 32]), b"event-data");
        let (transaction_root, transaction_proof) = single_leaf_proof(0, &transaction);
        let (receipts_root, receipt_proof) = single_leaf_proof(0, &receipt);
        let raw_header = header(transaction_root, receipts_root, 100);
        let header_hash = keccak256(&raw_header);
        let verified_header = verify_execution_header(&raw_header, header_hash).unwrap();
        let verified = verify_transaction_receipt(
            &verified_header,
            0,
            &transaction,
            &transaction_proof,
            &receipt,
            &receipt_proof,
        )
        .unwrap();
        assert_eq!(verified.transaction_hash, keccak256(&transaction));
        assert_eq!(verified.success, Some(true));
        assert_eq!(verified.logs.len(), 1);
        assert_eq!(verified.logs[0].address, settlement);

        let complete = verify_complete_block_body(
            &verified_header,
            std::slice::from_ref(&transaction),
            std::slice::from_ref(&receipt),
        )
        .unwrap();
        assert_eq!(complete.block_number(), 100);
        assert_eq!(complete.transactions().len(), 1);
        assert_eq!(complete.transactions()[0].logs().len(), 1);

        let decoded = decode_blob_transaction(&transaction).unwrap();
        assert_eq!(decoded.chain_id, 11_155_111);
        assert_eq!(decoded.to, settlement);
        assert_eq!(decoded.input, b"batch-calldata");
        assert_eq!(decoded.blob_versioned_hashes, vec![blob_hash]);
    }

    #[test]
    fn complete_body_rejects_omission_and_tampering() {
        let settlement = Address::from([0x11u8; 20]);
        let transaction = type_three_transaction(settlement, b"batch", B256::from([1u8; 32]));
        let receipt = receipt(settlement, B256::from([0x22u8; 32]), b"event");
        let raw_header = header(
            ordered_trie_root(std::slice::from_ref(&transaction)),
            ordered_trie_root(std::slice::from_ref(&receipt)),
            100,
        );
        let verified_header = verify_execution_header(&raw_header, keccak256(&raw_header)).unwrap();
        assert_eq!(
            verify_complete_block_body(&verified_header, &[], &[]),
            Err(L1ProofError::BlockBodyRootMismatch)
        );
        let mut tampered = transaction.clone();
        tampered.push(0);
        assert_eq!(
            verify_complete_block_body(&verified_header, &[tampered], &[receipt]),
            Err(L1ProofError::BlockBodyRootMismatch)
        );
    }

    #[test]
    fn header_chain_is_pinned_to_both_boundaries() {
        let tx_root = B256::from([2u8; 32]);
        let receipt_root = B256::from([3u8; 32]);
        let raw = header(tx_root, receipt_root, 100);
        let verified = verify_execution_header(&raw, keccak256(&raw)).unwrap();
        assert!(verify_header_chain(
            std::slice::from_ref(&verified),
            verified.parent_hash(),
            verified.hash()
        )
        .is_ok());
        assert_eq!(
            verify_header_chain(
                std::slice::from_ref(&verified),
                verified.parent_hash(),
                B256::from([9u8; 32])
            ),
            Err(L1ProofError::FinalityAnchorMismatch)
        );
    }

    #[test]
    fn rejects_tampered_header_and_typed_receipt_mismatch() {
        let settlement = Address::from([0x11u8; 20]);
        let transaction = type_three_transaction(settlement, b"batch", B256::from([1u8; 32]));
        let mut receipt = receipt(settlement, B256::from([0x22u8; 32]), b"event");
        receipt[0] = 2;
        let (transaction_root, transaction_proof) = single_leaf_proof(0, &transaction);
        let (receipts_root, receipt_proof) = single_leaf_proof(0, &receipt);
        let raw_header = header(transaction_root, receipts_root, 100);
        assert_eq!(
            verify_execution_header(&raw_header, B256::from([9u8; 32])),
            Err(L1ProofError::HeaderHashMismatch)
        );
        let verified_header = verify_execution_header(&raw_header, keccak256(&raw_header)).unwrap();
        assert_eq!(
            verify_transaction_receipt(
                &verified_header,
                0,
                &transaction,
                &transaction_proof,
                &receipt,
                &receipt_proof,
            ),
            Err(L1ProofError::TransactionReceiptTypeMismatch)
        );
    }
}
