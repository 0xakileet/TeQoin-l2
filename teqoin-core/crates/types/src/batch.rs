use alloy_primitives::B256;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BatchMetadata {
    pub batch_number: u64,
    pub l2_start_block: u64,
    pub l2_end_block: u64,
    pub state_root: B256,
    pub transactions_root: B256,
    pub withdrawals_root: B256,
    pub withdrawal_count: usize,
    pub transaction_count: usize,
    pub raw_size_bytes: usize,
    pub compressed_size_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompressionResult {
    pub data: Vec<u8>,
    pub algorithm: String,
    pub raw_size: usize,
    pub compressed_size: usize,
    pub ratio: f64,
}
