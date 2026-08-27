use crate::{compute_transactions_root, Batch, BATCH_VERSION};
use teqoin_merkle::{keccak256, MerkleTree};
use teqoin_types::TeQoinError;

/// Validation result with details
#[derive(Debug)]
pub struct ValidationResult {
    pub valid: bool,
    pub errors: Vec<String>,
}

/// Validate a decoded batch for correctness and integrity.
///
/// Checks:
/// 1. Version is supported
/// 2. Block range is valid (start <= end)
/// 3. Batch is not empty (has transactions or withdrawals)
/// 4. Transactions root matches recomputed root
/// 5. Withdrawals root matches recomputed root
/// 6. State roots are not zero (unless batch is empty)
pub fn validate_batch(batch: &Batch) -> ValidationResult {
    let mut errors = Vec::new();

    // Version check
    if batch.version != BATCH_VERSION {
        errors.push(format!(
            "Unknown version: {} (expected {})",
            batch.version, BATCH_VERSION
        ));
    }

    // Block range
    if batch.l2_start_block > batch.l2_end_block {
        errors.push(format!(
            "Invalid block range: start {} > end {}",
            batch.l2_start_block, batch.l2_end_block
        ));
    }

    // Not empty
    if batch.transactions.is_empty() && batch.withdrawals.is_empty() {
        errors.push("Batch is empty: no transactions and no withdrawals".into());
    }

    let computed_transactions_root = compute_transactions_root(&batch.transactions);
    if batch.transactions_root != computed_transactions_root {
        errors.push(format!(
            "Transactions root mismatch: header={} computed={}",
            batch.transactions_root, computed_transactions_root
        ));
    }

    // Verify withdrawals root
    if !batch.withdrawals.is_empty() {
        let leaves: Vec<_> = batch.withdrawals.iter().map(|w| w.to_leaf()).collect();
        match MerkleTree::from_withdrawals(&leaves) {
            Ok(tree) => {
                if tree.root() != batch.withdrawals_root {
                    errors.push(format!(
                        "Withdrawals root mismatch: header={} computed={}",
                        batch.withdrawals_root,
                        tree.root()
                    ));
                }
            }
            Err(e) => {
                errors.push(format!("Failed to build withdrawal Merkle tree: {}", e));
            }
        }
    } else {
        // Empty withdrawals — root should be keccak256("") or zero
        let empty_root = keccak256(&[]);
        if batch.withdrawals_root != empty_root
            && batch.withdrawals_root != alloy_primitives::B256::ZERO
        {
            errors.push(format!(
                "Non-empty withdrawals root for batch with no withdrawals: {}",
                batch.withdrawals_root
            ));
        }
    }

    // State roots should not be zero for non-empty batches
    if !batch.transactions.is_empty() {
        if batch.pre_state_root == alloy_primitives::B256::ZERO {
            errors.push("Pre-state root is zero".into());
        }
        if batch.post_state_root == alloy_primitives::B256::ZERO {
            errors.push("Post-state root is zero".into());
        }
    }

    // Timestamp sanity
    if batch.timestamp == 0 {
        errors.push("Timestamp is zero".into());
    }

    ValidationResult {
        valid: errors.is_empty(),
        errors,
    }
}

/// Quick check: just verify the encoding roundtrips correctly
pub fn verify_encoding_roundtrip(batch: &Batch) -> Result<(), TeQoinError> {
    let encoded = crate::encode::encode_batch(batch)?;
    let decoded = crate::decode::decode_batch(&encoded)?;

    if decoded.batch_number != batch.batch_number {
        return Err(TeQoinError::InvalidInput(
            "Roundtrip failed: batch_number mismatch".into(),
        ));
    }
    if decoded.transactions.len() != batch.transactions.len() {
        return Err(TeQoinError::InvalidInput(
            "Roundtrip failed: tx count mismatch".into(),
        ));
    }
    if decoded.withdrawals.len() != batch.withdrawals.len() {
        return Err(TeQoinError::InvalidInput(
            "Roundtrip failed: withdrawal count mismatch".into(),
        ));
    }
    if decoded.pre_state_root != batch.pre_state_root {
        return Err(TeQoinError::InvalidInput(
            "Roundtrip failed: pre_state_root mismatch".into(),
        ));
    }
    if decoded.l2_start_block != batch.l2_start_block {
        return Err(TeQoinError::InvalidInput(
            "Roundtrip failed: l2_start_block mismatch".into(),
        ));
    }
    if decoded.l2_end_block != batch.l2_end_block {
        return Err(TeQoinError::InvalidInput(
            "Roundtrip failed: l2_end_block mismatch".into(),
        ));
    }
    if decoded.timestamp != batch.timestamp {
        return Err(TeQoinError::InvalidInput(
            "Roundtrip failed: timestamp mismatch".into(),
        ));
    }
    if decoded.post_state_root != batch.post_state_root {
        return Err(TeQoinError::InvalidInput(
            "Roundtrip failed: post_state_root mismatch".into(),
        ));
    }
    if decoded.transactions_root != batch.transactions_root {
        return Err(TeQoinError::InvalidInput(
            "Roundtrip failed: transactions_root mismatch".into(),
        ));
    }
    if decoded.withdrawals_root != batch.withdrawals_root {
        return Err(TeQoinError::InvalidInput(
            "Roundtrip failed: withdrawals_root mismatch".into(),
        ));
    }

    // Verify each tx matches
    for (i, (orig, decoded_tx)) in batch
        .transactions
        .iter()
        .zip(decoded.transactions.iter())
        .enumerate()
    {
        if orig != decoded_tx {
            return Err(TeQoinError::InvalidInput(format!(
                "Roundtrip failed: tx {} data mismatch",
                i
            )));
        }
    }

    for (i, (orig, decoded_withdrawal)) in batch
        .withdrawals
        .iter()
        .zip(decoded.withdrawals.iter())
        .enumerate()
    {
        if orig.withdrawal_id != decoded_withdrawal.withdrawal_id
            || orig.token_address != decoded_withdrawal.token_address
            || orig.recipient != decoded_withdrawal.recipient
            || orig.amount != decoded_withdrawal.amount
        {
            return Err(TeQoinError::InvalidInput(format!(
                "Roundtrip failed: withdrawal {} data mismatch",
                i
            )));
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{compute_transactions_root, encode::encode_batch, Batch, WithdrawalData};
    use alloy_primitives::{address, B256, U256};
    use teqoin_merkle::MerkleTree;

    fn make_test_batch(tx_count: usize, wd_count: usize) -> Batch {
        let transactions: Vec<Vec<u8>> = (0..tx_count)
            .map(|i| {
                let mut tx = vec![0xa9, 0x05, 0x9c, 0xbb]; // transfer selector
                tx.extend_from_slice(&[0x00; 28]);
                tx.push(i as u8);
                tx.extend_from_slice(&[0x00; 31]);
                tx.push(1);
                tx
            })
            .collect();

        let withdrawals: Vec<WithdrawalData> = (0..wd_count)
            .map(|i| {
                let mut wid = [0u8; 32];
                wid[31] = i as u8;
                WithdrawalData {
                    withdrawal_id: B256::from(wid),
                    token_address: address!("dAC17F958D2ee523a2206206994597C13D831ec7"),
                    recipient: address!("000000000000000000000000000000000000dEaD"),
                    amount: U256::from(1000 * (i + 1)),
                }
            })
            .collect();

        // Compute real withdrawals root
        let withdrawals_root = if withdrawals.is_empty() {
            teqoin_merkle::keccak256(&[])
        } else {
            let leaves: Vec<_> = withdrawals.iter().map(|w| w.to_leaf()).collect();
            MerkleTree::from_withdrawals(&leaves).unwrap().root()
        };

        let mut pre = [0u8; 32];
        pre[0] = 0x11;
        let mut post = [0u8; 32];
        post[0] = 0x22;

        Batch {
            version: crate::BATCH_VERSION,
            batch_number: 42,
            l2_start_block: 1000,
            l2_end_block: 1099,
            timestamp: 1700000000,
            pre_state_root: B256::from(pre),
            post_state_root: B256::from(post),
            transactions_root: compute_transactions_root(&transactions),
            withdrawals_root,
            transactions,
            withdrawals,
        }
    }

    #[test]
    fn test_encode_decode_roundtrip() {
        let batch = make_test_batch(10, 5);
        verify_encoding_roundtrip(&batch).unwrap();
    }

    #[test]
    fn test_encode_decode_empty_withdrawals() {
        let batch = make_test_batch(5, 0);
        verify_encoding_roundtrip(&batch).unwrap();
    }

    #[test]
    fn test_encode_decode_large_batch() {
        let batch = make_test_batch(500, 100);
        verify_encoding_roundtrip(&batch).unwrap();
    }

    #[test]
    fn test_validate_correct_batch() {
        let batch = make_test_batch(10, 5);
        let result = validate_batch(&batch);
        assert!(result.valid, "Validation failed: {:?}", result.errors);
    }

    #[test]
    fn test_validate_wrong_withdrawals_root() {
        let mut batch = make_test_batch(10, 5);
        batch.withdrawals_root = B256::ZERO; // Wrong root
        let result = validate_batch(&batch);
        assert!(!result.valid);
        assert!(result
            .errors
            .iter()
            .any(|e| e.contains("Withdrawals root mismatch")));
    }

    #[test]
    fn test_validate_wrong_transactions_root() {
        let mut batch = make_test_batch(10, 5);
        batch.transactions_root = B256::ZERO; // Wrong root
        let result = validate_batch(&batch);
        assert!(!result.valid);
        assert!(result
            .errors
            .iter()
            .any(|e| e.contains("Transactions root mismatch")));
    }

    #[test]
    fn test_validate_tampered_transaction_payload() {
        let mut batch = make_test_batch(10, 5);
        batch.transactions[0][0] ^= 0xff;
        let result = validate_batch(&batch);
        assert!(!result.valid);
        assert!(result
            .errors
            .iter()
            .any(|e| e.contains("Transactions root mismatch")));
    }

    #[test]
    fn test_validate_invalid_block_range() {
        let mut batch = make_test_batch(10, 5);
        batch.l2_start_block = 2000;
        batch.l2_end_block = 1000;
        let result = validate_batch(&batch);
        assert!(!result.valid);
        assert!(result
            .errors
            .iter()
            .any(|e| e.contains("Invalid block range")));
    }

    #[test]
    fn test_decode_truncated_data() {
        let batch = make_test_batch(10, 5);
        let encoded = encode_batch(&batch).unwrap();
        // Truncate
        let result = crate::decode::decode_batch(&encoded[..100]);
        assert!(result.is_err());
    }

    #[test]
    fn test_deterministic_encoding() {
        let batch = make_test_batch(10, 5);
        let encoded1 = encode_batch(&batch).unwrap();
        let encoded2 = encode_batch(&batch).unwrap();
        assert_eq!(encoded1, encoded2, "Encoding must be deterministic");
    }

    #[test]
    fn test_golden_vector_v1() {
        let transactions = vec![
            hex::decode("deadbeef").unwrap(),
            hex::decode("0102030405").unwrap(),
        ];
        let withdrawals = vec![WithdrawalData {
            withdrawal_id: B256::from([0x11u8; 32]),
            token_address: address!("dAC17F958D2ee523a2206206994597C13D831ec7"),
            recipient: address!("000000000000000000000000000000000000dEaD"),
            amount: U256::from(1_000_000u64),
        }];
        let leaves: Vec<_> = withdrawals.iter().map(|w| w.to_leaf()).collect();
        let withdrawals_root = MerkleTree::from_withdrawals(&leaves).unwrap().root();
        let batch = Batch {
            version: crate::BATCH_VERSION,
            batch_number: 7,
            l2_start_block: 100,
            l2_end_block: 109,
            timestamp: 1_700_000_001,
            pre_state_root: B256::from([0x22u8; 32]),
            post_state_root: B256::from([0x33u8; 32]),
            transactions_root: compute_transactions_root(&transactions),
            withdrawals_root,
            transactions,
            withdrawals,
        };

        let encoded = encode_batch(&batch).unwrap();
        assert_eq!(encoded.len(), 286);
        assert_eq!(
            hex::encode(crate::hash_batch(&encoded)),
            "73c390e5305cac9b692f78407286ba8fcb6cfe3de129986bb7af954181c2e632"
        );
        assert_eq!(
            hex::encode(batch.transactions_root),
            "b25bf19827eb5c61d67a2da3b07cf266e55e8f4d60d98ea748b9df1aeb1c9a0a"
        );
        assert_eq!(
            hex::encode(batch.withdrawals_root),
            "3b60b4da018cb015d629e99d72c3d0ea2a61ef2b75f6052c1c7dfabddc5ecfe7"
        );
        assert_eq!(
            hex::encode(encoded),
            concat!(
                "0100000000000000070000000000000064000000000000006d000000006553f101",
                "2222222222222222222222222222222222222222222222222222222222222222",
                "3333333333333333333333333333333333333333333333333333333333333333",
                "b25bf19827eb5c61d67a2da3b07cf266e55e8f4d60d98ea748b9df1aeb1c9a0a",
                "3b60b4da018cb015d629e99d72c3d0ea2a61ef2b75f6052c1c7dfabddc5ecfe7",
                "0002000100000004deadbeef000000050102030405",
                "1111111111111111111111111111111111111111111111111111111111111111",
                "dac17f958d2ee523a2206206994597c13d831ec7",
                "000000000000000000000000000000000000dead",
                "00000000000000000000000000000000000000000000000000000000000f4240"
            )
        );
    }

    #[test]
    fn test_decode_rejects_trailing_data() {
        let batch = make_test_batch(1, 1);
        let mut encoded = encode_batch(&batch).unwrap();
        encoded.extend_from_slice(b"extra");

        let err = crate::decode::decode_batch(&encoded).unwrap_err();
        assert!(err.to_string().contains("Trailing data"));
    }

    #[test]
    fn test_decode_rejects_unknown_version() {
        let batch = make_test_batch(1, 1);
        let mut encoded = encode_batch(&batch).unwrap();
        encoded[0] = crate::BATCH_VERSION + 1;

        let err = crate::decode::decode_batch(&encoded).unwrap_err();
        assert!(err.to_string().contains("Unknown batch version"));
    }

    #[test]
    fn test_decode_rejects_tx_over_max_size() {
        let batch = make_test_batch(1, 0);
        let mut encoded = encode_batch(&batch).unwrap();
        encoded[crate::HEADER_SIZE..crate::HEADER_SIZE + 4]
            .copy_from_slice(&((crate::MAX_TX_SIZE as u32) + 1).to_be_bytes());

        let err = crate::decode::decode_batch(&encoded).unwrap_err();
        assert!(err.to_string().contains("Tx too large"));
    }

    #[test]
    fn test_encode_rejects_unknown_version() {
        let mut batch = make_test_batch(1, 1);
        batch.version = crate::BATCH_VERSION + 1;

        let err = encode_batch(&batch).unwrap_err();
        assert!(err.to_string().contains("Unknown batch version"));
    }

    #[test]
    fn test_encode_rejects_tx_over_max_size() {
        let mut batch = make_test_batch(0, 1);
        batch.transactions = vec![vec![0u8; crate::MAX_TX_SIZE + 1]];
        batch.transactions_root = compute_transactions_root(&batch.transactions);

        let err = encode_batch(&batch).unwrap_err();
        assert!(err.to_string().contains("Transaction too large"));
    }

    #[test]
    fn test_validate_rejects_empty_batch() {
        let batch = make_test_batch(0, 0);
        let result = validate_batch(&batch);

        assert!(!result.valid);
        assert!(result.errors.iter().any(|e| e.contains("Batch is empty")));
    }

    #[test]
    fn test_validate_rejects_zero_timestamp() {
        let mut batch = make_test_batch(1, 1);
        batch.timestamp = 0;
        let result = validate_batch(&batch);

        assert!(!result.valid);
        assert!(result
            .errors
            .iter()
            .any(|e| e.contains("Timestamp is zero")));
    }

    #[test]
    fn test_validate_rejects_zero_state_roots_when_transactions_exist() {
        let mut batch = make_test_batch(1, 0);
        batch.pre_state_root = B256::ZERO;
        batch.post_state_root = B256::ZERO;
        let result = validate_batch(&batch);

        assert!(!result.valid);
        assert!(result
            .errors
            .iter()
            .any(|e| e.contains("Pre-state root is zero")));
        assert!(result
            .errors
            .iter()
            .any(|e| e.contains("Post-state root is zero")));
    }

    #[test]
    fn test_encode_decode_max_u256_withdrawal_amount() {
        let mut batch = make_test_batch(1, 1);
        batch.withdrawals[0].amount = U256::MAX;
        let leaves: Vec<_> = batch.withdrawals.iter().map(|w| w.to_leaf()).collect();
        batch.withdrawals_root = MerkleTree::from_withdrawals(&leaves).unwrap().root();

        let encoded = encode_batch(&batch).unwrap();
        let decoded = crate::decode::decode_batch(&encoded).unwrap();
        assert_eq!(decoded.withdrawals[0].amount, U256::MAX);
        verify_encoding_roundtrip(&batch).unwrap();
    }
}
