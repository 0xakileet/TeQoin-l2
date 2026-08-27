use alloy_primitives::{Address, B256, U256};
use teqoin_types::TeQoinError;

pub const FP_CODEC_MAGIC: [u8; 4] = *b"TQF2";
pub const FP_CODEC_VERSION: u8 = 2;
pub const MAX_FP_BLOCKS: usize = 10_000;
pub const MAX_FP_EXTRA_DATA: usize = 32;
pub const MAX_FP_TRANSACTIONS: usize = 60_000;
pub const MAX_FP_WITHDRAWALS: usize = 10_000;
pub const MAX_FP_BATCH_SIZE: usize = 32 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecutionWithdrawalV2 {
    pub index: u64,
    pub validator_index: u64,
    pub address: Address,
    pub amount_gwei: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecutionBlockV2 {
    pub number: u64,
    pub parent_hash: B256,
    pub claimed_block_hash: B256,
    pub timestamp: u64,
    pub coinbase: Address,
    pub gas_limit: u64,
    pub claimed_gas_used: u64,
    pub base_fee_per_gas: U256,
    pub prev_randao: B256,
    pub extra_data: Vec<u8>,
    pub parent_beacon_block_root: Option<B256>,
    pub claimed_transactions_root: B256,
    pub claimed_receipts_root: B256,
    pub claimed_logs_bloom_hash: B256,
    pub claimed_post_state_root: B256,
    pub transactions: Vec<Vec<u8>>,
    pub withdrawals: Vec<ExecutionWithdrawalV2>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FaultProofBatchV2 {
    pub l2_chain_id: u64,
    pub batch_number: u64,
    pub l2_start_block: u64,
    pub l2_end_block: u64,
    pub chain_config_hash: B256,
    pub agreed_parent_block_hash: B256,
    pub agreed_pre_state_root: B256,
    pub claimed_post_state_root: B256,
    pub blocks: Vec<ExecutionBlockV2>,
}

fn invalid(message: impl Into<String>) -> TeQoinError {
    TeQoinError::InvalidInput(message.into())
}

fn put_u16(out: &mut Vec<u8>, value: usize) -> Result<(), TeQoinError> {
    let value = u16::try_from(value).map_err(|_| invalid("u16 length overflow"))?;
    out.extend_from_slice(&value.to_be_bytes());
    Ok(())
}

fn put_u32(out: &mut Vec<u8>, value: usize) -> Result<(), TeQoinError> {
    let value = u32::try_from(value).map_err(|_| invalid("u32 length overflow"))?;
    out.extend_from_slice(&value.to_be_bytes());
    Ok(())
}

pub fn encode_fault_proof_batch_v2(batch: &FaultProofBatchV2) -> Result<Vec<u8>, TeQoinError> {
    validate_fault_proof_batch_v2(batch)?;
    let mut out = Vec::new();
    out.extend_from_slice(&FP_CODEC_MAGIC);
    out.push(FP_CODEC_VERSION);
    out.extend_from_slice(&batch.l2_chain_id.to_be_bytes());
    out.extend_from_slice(&batch.batch_number.to_be_bytes());
    out.extend_from_slice(&batch.l2_start_block.to_be_bytes());
    out.extend_from_slice(&batch.l2_end_block.to_be_bytes());
    out.extend_from_slice(batch.chain_config_hash.as_slice());
    out.extend_from_slice(batch.agreed_parent_block_hash.as_slice());
    out.extend_from_slice(batch.agreed_pre_state_root.as_slice());
    out.extend_from_slice(batch.claimed_post_state_root.as_slice());
    put_u32(&mut out, batch.blocks.len())?;

    for block in &batch.blocks {
        out.extend_from_slice(&block.number.to_be_bytes());
        out.extend_from_slice(block.parent_hash.as_slice());
        out.extend_from_slice(block.claimed_block_hash.as_slice());
        out.extend_from_slice(&block.timestamp.to_be_bytes());
        out.extend_from_slice(block.coinbase.as_slice());
        out.extend_from_slice(&block.gas_limit.to_be_bytes());
        out.extend_from_slice(&block.claimed_gas_used.to_be_bytes());
        out.extend_from_slice(&block.base_fee_per_gas.to_be_bytes::<32>());
        out.extend_from_slice(block.prev_randao.as_slice());
        put_u16(&mut out, block.extra_data.len())?;
        out.extend_from_slice(&block.extra_data);
        match block.parent_beacon_block_root {
            Some(root) => {
                out.push(1);
                out.extend_from_slice(root.as_slice());
            }
            None => out.push(0),
        }
        out.extend_from_slice(block.claimed_transactions_root.as_slice());
        out.extend_from_slice(block.claimed_receipts_root.as_slice());
        out.extend_from_slice(block.claimed_logs_bloom_hash.as_slice());
        out.extend_from_slice(block.claimed_post_state_root.as_slice());
        put_u32(&mut out, block.transactions.len())?;
        for tx in &block.transactions {
            put_u32(&mut out, tx.len())?;
            out.extend_from_slice(tx);
        }
        put_u32(&mut out, block.withdrawals.len())?;
        for withdrawal in &block.withdrawals {
            out.extend_from_slice(&withdrawal.index.to_be_bytes());
            out.extend_from_slice(&withdrawal.validator_index.to_be_bytes());
            out.extend_from_slice(withdrawal.address.as_slice());
            out.extend_from_slice(&withdrawal.amount_gwei.to_be_bytes());
        }
        if out.len() > MAX_FP_BATCH_SIZE {
            return Err(invalid("fault-proof batch exceeds size limit"));
        }
    }
    Ok(out)
}

pub fn validate_fault_proof_batch_v2(batch: &FaultProofBatchV2) -> Result<(), TeQoinError> {
    if batch.l2_chain_id == 0 || batch.chain_config_hash == B256::ZERO {
        return Err(invalid("missing chain identity"));
    }
    if batch.blocks.is_empty() || batch.blocks.len() > MAX_FP_BLOCKS {
        return Err(invalid("invalid block count"));
    }
    if batch.l2_start_block > batch.l2_end_block
        || batch.blocks.first().map(|b| b.number) != Some(batch.l2_start_block)
        || batch.blocks.last().map(|b| b.number) != Some(batch.l2_end_block)
    {
        return Err(invalid("batch range does not match block envelopes"));
    }
    let mut tx_count = 0usize;
    let mut withdrawal_count = 0usize;
    let mut expected_number = batch.l2_start_block;
    let mut expected_parent = batch.agreed_parent_block_hash;
    for block in &batch.blocks {
        if block.number != expected_number || block.parent_hash != expected_parent {
            return Err(invalid("block number or parent linkage mismatch"));
        }
        if block.claimed_block_hash == B256::ZERO || block.claimed_post_state_root == B256::ZERO {
            return Err(invalid("missing claimed block commitment"));
        }
        if block.extra_data.len() > MAX_FP_EXTRA_DATA {
            return Err(invalid("extra data exceeds consensus limit"));
        }
        tx_count = tx_count
            .checked_add(block.transactions.len())
            .ok_or_else(|| invalid("tx count overflow"))?;
        withdrawal_count = withdrawal_count
            .checked_add(block.withdrawals.len())
            .ok_or_else(|| invalid("withdrawal count overflow"))?;
        if tx_count > MAX_FP_TRANSACTIONS || withdrawal_count > MAX_FP_WITHDRAWALS {
            return Err(invalid("batch item count exceeds limit"));
        }
        expected_number = expected_number
            .checked_add(1)
            .ok_or_else(|| invalid("block number overflow"))?;
        expected_parent = block.claimed_block_hash;
    }
    if batch.blocks.last().map(|b| b.claimed_post_state_root) != Some(batch.claimed_post_state_root)
    {
        return Err(invalid("terminal state root mismatch"));
    }
    Ok(())
}

struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, len: usize) -> Result<&'a [u8], TeQoinError> {
        let end = self
            .pos
            .checked_add(len)
            .ok_or_else(|| invalid("offset overflow"))?;
        if end > self.data.len() {
            return Err(invalid("truncated fault-proof batch"));
        }
        let value = &self.data[self.pos..end];
        self.pos = end;
        Ok(value)
    }
    fn u8(&mut self) -> Result<u8, TeQoinError> {
        Ok(self.take(1)?[0])
    }
    fn u16(&mut self) -> Result<u16, TeQoinError> {
        Ok(u16::from_be_bytes(self.take(2)?.try_into().unwrap()))
    }
    fn u32(&mut self) -> Result<u32, TeQoinError> {
        Ok(u32::from_be_bytes(self.take(4)?.try_into().unwrap()))
    }
    fn u64(&mut self) -> Result<u64, TeQoinError> {
        Ok(u64::from_be_bytes(self.take(8)?.try_into().unwrap()))
    }
    fn b256(&mut self) -> Result<B256, TeQoinError> {
        Ok(B256::from_slice(self.take(32)?))
    }
    fn address(&mut self) -> Result<Address, TeQoinError> {
        Ok(Address::from_slice(self.take(20)?))
    }
    fn u256(&mut self) -> Result<U256, TeQoinError> {
        Ok(U256::from_be_slice(self.take(32)?))
    }
}

pub fn decode_fault_proof_batch_v2(data: &[u8]) -> Result<FaultProofBatchV2, TeQoinError> {
    if data.len() > MAX_FP_BATCH_SIZE {
        return Err(invalid("fault-proof batch exceeds size limit"));
    }
    let mut r = Reader { data, pos: 0 };
    if r.take(4)? != FP_CODEC_MAGIC || r.u8()? != FP_CODEC_VERSION {
        return Err(invalid("unsupported fault-proof codec"));
    }
    let l2_chain_id = r.u64()?;
    let batch_number = r.u64()?;
    let l2_start_block = r.u64()?;
    let l2_end_block = r.u64()?;
    let chain_config_hash = r.b256()?;
    let agreed_parent_block_hash = r.b256()?;
    let agreed_pre_state_root = r.b256()?;
    let claimed_post_state_root = r.b256()?;
    let block_count = r.u32()? as usize;
    if block_count == 0 || block_count > MAX_FP_BLOCKS {
        return Err(invalid("invalid block count"));
    }
    let mut blocks = Vec::with_capacity(block_count);
    for _ in 0..block_count {
        let number = r.u64()?;
        let parent_hash = r.b256()?;
        let claimed_block_hash = r.b256()?;
        let timestamp = r.u64()?;
        let coinbase = r.address()?;
        let gas_limit = r.u64()?;
        let claimed_gas_used = r.u64()?;
        let base_fee_per_gas = r.u256()?;
        let prev_randao = r.b256()?;
        let extra_len = r.u16()? as usize;
        if extra_len > MAX_FP_EXTRA_DATA {
            return Err(invalid("extra data exceeds consensus limit"));
        }
        let extra_data = r.take(extra_len)?.to_vec();
        let parent_beacon_block_root = match r.u8()? {
            0 => None,
            1 => Some(r.b256()?),
            _ => return Err(invalid("invalid beacon-root flag")),
        };
        let claimed_transactions_root = r.b256()?;
        let claimed_receipts_root = r.b256()?;
        let claimed_logs_bloom_hash = r.b256()?;
        let claimed_post_state_root_block = r.b256()?;
        let tx_count = r.u32()? as usize;
        if tx_count > MAX_FP_TRANSACTIONS {
            return Err(invalid("invalid transaction count"));
        }
        let mut transactions = Vec::with_capacity(tx_count);
        for _ in 0..tx_count {
            let len = r.u32()? as usize;
            if len > super::MAX_TX_SIZE {
                return Err(invalid("transaction exceeds size limit"));
            }
            transactions.push(r.take(len)?.to_vec());
        }
        let withdrawal_count = r.u32()? as usize;
        if withdrawal_count > MAX_FP_WITHDRAWALS {
            return Err(invalid("invalid withdrawal count"));
        }
        let mut withdrawals = Vec::with_capacity(withdrawal_count);
        for _ in 0..withdrawal_count {
            withdrawals.push(ExecutionWithdrawalV2 {
                index: r.u64()?,
                validator_index: r.u64()?,
                address: r.address()?,
                amount_gwei: r.u64()?,
            });
        }
        blocks.push(ExecutionBlockV2 {
            number,
            parent_hash,
            claimed_block_hash,
            timestamp,
            coinbase,
            gas_limit,
            claimed_gas_used,
            base_fee_per_gas,
            prev_randao,
            extra_data,
            parent_beacon_block_root,
            claimed_transactions_root,
            claimed_receipts_root,
            claimed_logs_bloom_hash,
            claimed_post_state_root: claimed_post_state_root_block,
            transactions,
            withdrawals,
        });
    }
    if r.pos != data.len() {
        return Err(invalid("trailing bytes in fault-proof batch"));
    }
    let batch = FaultProofBatchV2 {
        l2_chain_id,
        batch_number,
        l2_start_block,
        l2_end_block,
        chain_config_hash,
        agreed_parent_block_hash,
        agreed_pre_state_root,
        claimed_post_state_root,
        blocks,
    };
    validate_fault_proof_batch_v2(&batch)?;
    if encode_fault_proof_batch_v2(&batch)? != data {
        return Err(invalid("non-canonical fault-proof encoding"));
    }
    Ok(batch)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hash(byte: u8) -> B256 {
        B256::from([byte; 32])
    }
    fn block(number: u64, parent: B256, block_hash: B256, post: B256) -> ExecutionBlockV2 {
        ExecutionBlockV2 {
            number,
            parent_hash: parent,
            claimed_block_hash: block_hash,
            timestamp: 1_800_000_000 + number,
            coinbase: Address::from([0x11; 20]),
            gas_limit: 30_000_000,
            claimed_gas_used: 21_000,
            base_fee_per_gas: U256::from(8),
            prev_randao: hash(0x22),
            extra_data: b"teqoin".to_vec(),
            parent_beacon_block_root: Some(hash(0x23)),
            claimed_transactions_root: hash(0x30),
            claimed_receipts_root: hash(0x31),
            claimed_logs_bloom_hash: hash(0x32),
            claimed_post_state_root: post,
            transactions: vec![vec![0x02, number as u8]],
            withdrawals: vec![],
        }
    }
    fn batch() -> FaultProofBatchV2 {
        let parent = hash(1);
        let b1 = block(101, parent, hash(2), hash(3));
        let b2 = block(102, hash(2), hash(4), hash(5));
        FaultProofBatchV2 {
            l2_chain_id: 420_377,
            batch_number: 2,
            l2_start_block: 101,
            l2_end_block: 102,
            chain_config_hash: hash(9),
            agreed_parent_block_hash: parent,
            agreed_pre_state_root: hash(8),
            claimed_post_state_root: hash(5),
            blocks: vec![b1, b2],
        }
    }
    #[test]
    fn roundtrip_is_canonical() {
        let value = batch();
        let encoded = encode_fault_proof_batch_v2(&value).unwrap();
        assert_eq!(decode_fault_proof_batch_v2(&encoded).unwrap(), value);
        assert_eq!(
            encode_fault_proof_batch_v2(&decode_fault_proof_batch_v2(&encoded).unwrap()).unwrap(),
            encoded
        );
    }
    #[test]
    fn rejects_parent_gap() {
        let mut value = batch();
        value.blocks[1].parent_hash = hash(0xff);
        assert!(encode_fault_proof_batch_v2(&value).is_err());
    }
    #[test]
    fn rejects_terminal_root_mismatch() {
        let mut value = batch();
        value.claimed_post_state_root = hash(0xff);
        assert!(encode_fault_proof_batch_v2(&value).is_err());
    }
    #[test]
    fn rejects_trailing_and_truncated_data() {
        let encoded = encode_fault_proof_batch_v2(&batch()).unwrap();
        let mut trailing = encoded.clone();
        trailing.push(0);
        assert!(decode_fault_proof_batch_v2(&trailing).is_err());
        assert!(decode_fault_proof_batch_v2(&encoded[..encoded.len() - 1]).is_err());
    }
}
