//! TeQoin Batch Codec
//!
//! Deterministic encoding, decoding, hashing, and validation of L2 batches.
//!
//! A batch is a collection of L2 blocks submitted to L1 as a single transaction.
//! The encoding must be deterministic: same input always produces identical bytes.
//! This is critical for fraud proofs — the FaultProofVM must decode and re-execute.
//!
//! Batch binary format (v1):
//! ```text
//! ┌─────────────────────────────────────────────┐
//! │ Header (fixed 165 bytes)                     │
//! │  version:           u8     (1 byte)          │
//! │  batch_number:      u64    (8 bytes, BE)     │
//! │  l2_start_block:    u64    (8 bytes, BE)     │
//! │  l2_end_block:      u64    (8 bytes, BE)     │
//! │  timestamp:         u64    (8 bytes, BE)     │
//! │  pre_state_root:    B256   (32 bytes)        │
//! │  post_state_root:   B256   (32 bytes)        │
//! │  transactions_root: B256   (32 bytes)        │
//! │  withdrawals_root:  B256   (32 bytes)        │
//! │  tx_count:          u16    (2 bytes, BE)     │
//! │  withdrawal_count:  u16    (2 bytes, BE)     │
//! ├─────────────────────────────────────────────┤
//! │ Transaction data                             │
//! │  For each tx:                                │
//! │    tx_len: u32 (4 bytes, BE)                 │
//! │    tx_data: [u8; tx_len]                     │
//! ├─────────────────────────────────────────────┤
//! │ Withdrawal data                              │
//! │  For each withdrawal:                        │
//! │    withdrawal_id:    B256   (32 bytes)       │
//! │    token_address:    Address (20 bytes)      │
//! │    recipient:        Address (20 bytes)      │
//! │    amount:           U256   (32 bytes, BE)   │
//! └─────────────────────────────────────────────┘
//! ```

use alloy_primitives::{Address, B256, U256};
use teqoin_merkle::keccak256;
use teqoin_types::WithdrawalLeaf;

pub mod decode;
pub mod encode;
pub mod v2;
pub mod v3;
pub mod validate;

pub use decode::*;
pub use encode::*;
pub use v2::*;
pub use v3::*;
pub use validate::*;

/// Current batch format version
pub const BATCH_VERSION: u8 = 1;

/// Fixed header size in bytes
pub const HEADER_SIZE: usize = 165;

/// Maximum transactions per batch.
///
/// The live L1 batch contract currently requires 100-block boundaries. Dense
/// testnet windows can exceed 10k transaction hashes even when the encoded
/// batch remains well under MAX_BATCH_SIZE, so keep this below the u16 wire
/// count limit while letting size be governed by MAX_BATCH_SIZE.
pub const MAX_TX_COUNT: usize = 60_000;

/// Maximum withdrawals per batch
pub const MAX_WITHDRAWAL_COUNT: usize = 10_000;

/// Maximum single transaction size (1 MB)
pub const MAX_TX_SIZE: usize = 1_048_576;

/// Maximum total batch size (16 MB)
pub const MAX_BATCH_SIZE: usize = 16_777_216;

/// A decoded L2 batch
#[derive(Debug, Clone)]
pub struct Batch {
    pub version: u8,
    pub batch_number: u64,
    pub l2_start_block: u64,
    pub l2_end_block: u64,
    pub timestamp: u64,
    pub pre_state_root: B256,
    pub post_state_root: B256,
    pub transactions_root: B256,
    pub withdrawals_root: B256,
    pub transactions: Vec<Vec<u8>>,
    pub withdrawals: Vec<WithdrawalData>,
}

/// Withdrawal data as stored in the batch
#[derive(Debug, Clone)]
pub struct WithdrawalData {
    pub withdrawal_id: B256,
    pub token_address: Address,
    pub recipient: Address,
    pub amount: U256,
}

impl WithdrawalData {
    /// Size of one serialized withdrawal: 32 + 20 + 20 + 32 = 104 bytes
    pub const SERIALIZED_SIZE: usize = 104;

    /// Convert to WithdrawalLeaf for Merkle tree
    pub fn to_leaf(&self) -> WithdrawalLeaf {
        WithdrawalLeaf {
            withdrawal_id: self.withdrawal_id,
            token_address: self.token_address,
            recipient: self.recipient,
            amount: self.amount,
        }
    }
}

/// Hash a complete encoded batch — this is the batch commitment posted to L1
pub fn hash_batch(encoded: &[u8]) -> B256 {
    keccak256(encoded)
}

/// Compute the transactions root (Merkle root of all tx hashes)
pub fn compute_transactions_root(transactions: &[Vec<u8>]) -> B256 {
    if transactions.is_empty() {
        return keccak256(&[]);
    }
    let tx_hashes: Vec<B256> = transactions.iter().map(|tx| keccak256(tx)).collect();
    match teqoin_merkle::MerkleTree::from_hashes(tx_hashes) {
        Ok(tree) => tree.root(),
        Err(_) => keccak256(&[]),
    }
}

/// Calculate the size of an encoded batch without actually encoding it
pub fn estimate_batch_size(
    tx_count: usize,
    tx_total_bytes: usize,
    withdrawal_count: usize,
) -> usize {
    HEADER_SIZE
        + (tx_count * 4) // length prefixes
        + tx_total_bytes  // transaction data
        + (withdrawal_count * WithdrawalData::SERIALIZED_SIZE)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_estimate_batch_size() {
        // 10 txs averaging 200 bytes + 5 withdrawals
        let size = estimate_batch_size(10, 2000, 5);
        // 165 + 40 + 2000 + 520 = 2725
        assert_eq!(size, 2725);
    }

    #[test]
    fn test_hash_batch() {
        let data = vec![1, 2, 3, 4, 5];
        let hash = hash_batch(&data);
        assert_ne!(hash, B256::ZERO);
    }

    #[test]
    fn empty_transactions_root_is_keccak_empty() {
        assert_eq!(
            compute_transactions_root(&[]),
            teqoin_merkle::keccak256(&[])
        );
    }

    #[test]
    fn transactions_root_is_deterministic_and_order_sensitive() {
        let transactions = vec![b"tx-a".to_vec(), b"tx-b".to_vec(), b"tx-c".to_vec()];
        let mut reversed = transactions.clone();
        reversed.reverse();

        assert_eq!(
            compute_transactions_root(&transactions),
            compute_transactions_root(&transactions)
        );
        assert_ne!(
            compute_transactions_root(&transactions),
            compute_transactions_root(&reversed)
        );
    }

    #[test]
    fn estimate_batch_size_handles_empty_and_exact_components() {
        assert_eq!(estimate_batch_size(0, 0, 0), HEADER_SIZE);
        assert_eq!(
            estimate_batch_size(2, 300, 3),
            HEADER_SIZE + (2 * 4) + 300 + (3 * WithdrawalData::SERIALIZED_SIZE)
        );
    }

    #[test]
    fn withdrawal_data_to_leaf_preserves_commitment_fields() {
        let withdrawal = WithdrawalData {
            withdrawal_id: B256::from([0x11; 32]),
            token_address: Address::from([0x22; 20]),
            recipient: Address::from([0x33; 20]),
            amount: U256::from(123u64),
        };

        let leaf = withdrawal.to_leaf();
        assert_eq!(leaf.withdrawal_id, withdrawal.withdrawal_id);
        assert_eq!(leaf.token_address, withdrawal.token_address);
        assert_eq!(leaf.recipient, withdrawal.recipient);
        assert_eq!(leaf.amount, withdrawal.amount);
    }
}
