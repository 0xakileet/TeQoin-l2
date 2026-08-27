use crate::{
    Batch, WithdrawalData, BATCH_VERSION, HEADER_SIZE, MAX_BATCH_SIZE, MAX_TX_COUNT, MAX_TX_SIZE,
    MAX_WITHDRAWAL_COUNT,
};
use teqoin_types::TeQoinError;

/// Encode a batch into deterministic binary format.
///
/// The output is always the same for the same input — critical for fraud proofs.
pub fn encode_batch(batch: &Batch) -> Result<Vec<u8>, TeQoinError> {
    if batch.version != BATCH_VERSION {
        return Err(TeQoinError::InvalidInput(format!(
            "Unknown batch version: {} (expected {})",
            batch.version, BATCH_VERSION
        )));
    }

    // Validate counts
    if batch.transactions.len() > MAX_TX_COUNT {
        return Err(TeQoinError::InvalidInput(format!(
            "Too many transactions: {} (max {})",
            batch.transactions.len(),
            MAX_TX_COUNT
        )));
    }
    if batch.withdrawals.len() > MAX_WITHDRAWAL_COUNT {
        return Err(TeQoinError::InvalidInput(format!(
            "Too many withdrawals: {} (max {})",
            batch.withdrawals.len(),
            MAX_WITHDRAWAL_COUNT
        )));
    }

    // Calculate total size
    let tx_data_size: usize = batch.transactions.iter().map(|tx| 4 + tx.len()).sum();
    let wd_data_size = batch.withdrawals.len() * WithdrawalData::SERIALIZED_SIZE;
    let total_size = HEADER_SIZE + tx_data_size + wd_data_size;

    if total_size > MAX_BATCH_SIZE {
        return Err(TeQoinError::InvalidInput(format!(
            "Batch too large: {} bytes (max {})",
            total_size, MAX_BATCH_SIZE
        )));
    }

    let mut buf = Vec::with_capacity(total_size);

    // ── Header ──
    buf.push(batch.version);
    buf.extend_from_slice(&batch.batch_number.to_be_bytes());
    buf.extend_from_slice(&batch.l2_start_block.to_be_bytes());
    buf.extend_from_slice(&batch.l2_end_block.to_be_bytes());
    buf.extend_from_slice(&batch.timestamp.to_be_bytes());
    buf.extend_from_slice(batch.pre_state_root.as_slice());
    buf.extend_from_slice(batch.post_state_root.as_slice());
    buf.extend_from_slice(batch.transactions_root.as_slice());
    buf.extend_from_slice(batch.withdrawals_root.as_slice());
    buf.extend_from_slice(&(batch.transactions.len() as u16).to_be_bytes());
    buf.extend_from_slice(&(batch.withdrawals.len() as u16).to_be_bytes());

    debug_assert_eq!(buf.len(), HEADER_SIZE);

    // ── Transactions ──
    for tx in &batch.transactions {
        if tx.len() > MAX_TX_SIZE {
            return Err(TeQoinError::InvalidInput(format!(
                "Transaction too large: {} bytes (max {})",
                tx.len(),
                MAX_TX_SIZE
            )));
        }
        buf.extend_from_slice(&(tx.len() as u32).to_be_bytes());
        buf.extend_from_slice(tx);
    }

    // ── Withdrawals ──
    for wd in &batch.withdrawals {
        buf.extend_from_slice(wd.withdrawal_id.as_slice());
        buf.extend_from_slice(wd.token_address.as_slice());
        buf.extend_from_slice(wd.recipient.as_slice());
        buf.extend_from_slice(&wd.amount.to_be_bytes::<32>());
    }

    debug_assert_eq!(buf.len(), total_size);

    Ok(buf)
}
