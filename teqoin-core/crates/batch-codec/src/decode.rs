use crate::{
    Batch, WithdrawalData, BATCH_VERSION, HEADER_SIZE, MAX_BATCH_SIZE, MAX_TX_COUNT, MAX_TX_SIZE,
    MAX_WITHDRAWAL_COUNT,
};
use alloy_primitives::{Address, B256, U256};
use teqoin_types::TeQoinError;

/// Decode a batch from binary format.
///
/// Returns the same Batch struct that was encoded — deterministic roundtrip.
pub fn decode_batch(data: &[u8]) -> Result<Batch, TeQoinError> {
    if data.len() < HEADER_SIZE {
        return Err(TeQoinError::InvalidInput(format!(
            "Batch too short: {} bytes (minimum {})",
            data.len(),
            HEADER_SIZE
        )));
    }

    if data.len() > MAX_BATCH_SIZE {
        return Err(TeQoinError::InvalidInput(format!(
            "Batch too large: {} bytes (max {})",
            data.len(),
            MAX_BATCH_SIZE
        )));
    }

    let mut pos = 0;

    // ── Header ──
    let version = data[pos];
    pos += 1;
    if version != BATCH_VERSION {
        return Err(TeQoinError::InvalidInput(format!(
            "Unknown batch version: {} (expected {})",
            version, BATCH_VERSION
        )));
    }

    let batch_number = u64::from_be_bytes(data[pos..pos + 8].try_into().unwrap());
    pos += 8;
    let l2_start_block = u64::from_be_bytes(data[pos..pos + 8].try_into().unwrap());
    pos += 8;
    let l2_end_block = u64::from_be_bytes(data[pos..pos + 8].try_into().unwrap());
    pos += 8;
    let timestamp = u64::from_be_bytes(data[pos..pos + 8].try_into().unwrap());
    pos += 8;

    let pre_state_root = B256::from_slice(&data[pos..pos + 32]);
    pos += 32;
    let post_state_root = B256::from_slice(&data[pos..pos + 32]);
    pos += 32;
    let transactions_root = B256::from_slice(&data[pos..pos + 32]);
    pos += 32;
    let withdrawals_root = B256::from_slice(&data[pos..pos + 32]);
    pos += 32;

    let tx_count = u16::from_be_bytes(data[pos..pos + 2].try_into().unwrap()) as usize;
    pos += 2;
    let withdrawal_count = u16::from_be_bytes(data[pos..pos + 2].try_into().unwrap()) as usize;
    pos += 2;

    if tx_count > MAX_TX_COUNT {
        return Err(TeQoinError::InvalidInput(format!(
            "Too many txs: {}",
            tx_count
        )));
    }
    if withdrawal_count > MAX_WITHDRAWAL_COUNT {
        return Err(TeQoinError::InvalidInput(format!(
            "Too many withdrawals: {}",
            withdrawal_count
        )));
    }

    debug_assert_eq!(pos, HEADER_SIZE);

    // ── Transactions ──
    let mut transactions = Vec::with_capacity(tx_count);
    for _ in 0..tx_count {
        if pos + 4 > data.len() {
            return Err(TeQoinError::InvalidInput(
                "Truncated: missing tx length".into(),
            ));
        }
        let tx_len = u32::from_be_bytes(data[pos..pos + 4].try_into().unwrap()) as usize;
        pos += 4;

        if tx_len > MAX_TX_SIZE {
            return Err(TeQoinError::InvalidInput(format!(
                "Tx too large: {}",
                tx_len
            )));
        }
        if pos + tx_len > data.len() {
            return Err(TeQoinError::InvalidInput(
                "Truncated: missing tx data".into(),
            ));
        }
        transactions.push(data[pos..pos + tx_len].to_vec());
        pos += tx_len;
    }

    // ── Withdrawals ──
    let mut withdrawals = Vec::with_capacity(withdrawal_count);
    for _ in 0..withdrawal_count {
        if pos + WithdrawalData::SERIALIZED_SIZE > data.len() {
            return Err(TeQoinError::InvalidInput(
                "Truncated: missing withdrawal data".into(),
            ));
        }
        let withdrawal_id = B256::from_slice(&data[pos..pos + 32]);
        pos += 32;

        let mut addr_buf = [0u8; 20];
        addr_buf.copy_from_slice(&data[pos..pos + 20]);
        pos += 20;
        let token_address = Address::from(addr_buf);

        addr_buf.copy_from_slice(&data[pos..pos + 20]);
        pos += 20;
        let recipient = Address::from(addr_buf);

        let amount = U256::from_be_bytes::<32>(data[pos..pos + 32].try_into().unwrap());
        pos += 32;

        withdrawals.push(WithdrawalData {
            withdrawal_id,
            token_address,
            recipient,
            amount,
        });
    }

    if pos != data.len() {
        return Err(TeQoinError::InvalidInput(format!(
            "Trailing data: {} bytes remaining after decode",
            data.len() - pos
        )));
    }

    Ok(Batch {
        version,
        batch_number,
        l2_start_block,
        l2_end_block,
        timestamp,
        pre_state_root,
        post_state_root,
        transactions_root,
        withdrawals_root,
        transactions,
        withdrawals,
    })
}
