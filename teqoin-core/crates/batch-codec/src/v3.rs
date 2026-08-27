//! Mainnet fault-proof batch codec V3.
//!
//! V3 is intentionally separate from the legacy testnet codecs. It carries the
//! ordered block envelopes plus every L1 source record needed to derive deposit
//! and forced-call type-0x7e transactions without a trusted database.

use std::collections::HashSet;

use alloy_primitives::{Address, B256, U256};
use teqoin_commitments::{
    forced_range_root_v1, system_depositor_v1, transactions_root_v1, withdrawals_root_v1,
    CommitmentError, DepositMessageV1, DepositSourceV1, ForcedCallV2, ForcedResultV1,
    ForcedSourceV1, L1OriginTransactionV1, WithdrawalMessageV3, DEPOSIT_GAS_LIMIT_V1,
};
use teqoin_types::TeQoinError;

pub const FP_CODEC_MAGIC_V3: [u8; 4] = *b"TQF3";
pub const FP_CODEC_VERSION_V3: u8 = 3;
pub const DERIVATION_VERSION_V1: u8 = 1;
pub const MAX_FP_BLOCKS_V3: usize = 10_000;
pub const MAX_FP_EXTRA_DATA_V3: usize = 32;
pub const MAX_FP_TRANSACTIONS_V3: usize = 60_000;
pub const MAX_FP_WITHDRAWALS_V3: usize = 10_000;
pub const MAX_FP_DEPOSITS_V3: usize = 10_000;
pub const MAX_FP_FORCED_CALLS_V3: usize = 256;
/// Consensus limit shared with Batch Header V5's uncompressed DA bound.
pub const MAX_FP_BATCH_SIZE_V3: usize = teqoin_commitments::MAX_UNCOMPRESSED_BATCH_BYTES_V1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum TransactionKindV3 {
    User = 0,
    Deposit = 1,
    Forced = 2,
}

impl TryFrom<u8> for TransactionKindV3 {
    type Error = TeQoinError;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            0 => Ok(Self::User),
            1 => Ok(Self::Deposit),
            2 => Ok(Self::Forced),
            _ => Err(invalid("unknown V3 transaction kind")),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CanonicalTransactionV3 {
    pub kind: TransactionKindV3,
    pub encoded: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct L1SourcePositionV1 {
    pub block_number: u64,
    pub transaction_index: u32,
    pub log_index: u32,
    pub block_hash: B256,
    pub transaction_hash: B256,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DepositRecordV1 {
    pub transaction_index: u32,
    pub gas_limit: u64,
    pub source: L1SourcePositionV1,
    pub message: DepositMessageV1,
    pub deposit_id: B256,
    pub source_hash: B256,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForcedExecutionResultV1 {
    pub success: bool,
    pub gas_used: u64,
    pub return_data_hash: B256,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForcedCallRecordV1 {
    pub transaction_index: u32,
    pub source: L1SourcePositionV1,
    pub queue_index: u64,
    pub enqueuer: Address,
    pub target: Address,
    pub gas_limit: u64,
    pub data: Vec<u8>,
    pub call_hash: B256,
    pub source_hash: B256,
    pub result: ForcedExecutionResultV1,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WithdrawalRecordV3 {
    pub transaction_index: u32,
    pub log_index: u32,
    pub message: WithdrawalMessageV3,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecutionBlockV3 {
    pub number: u64,
    pub parent_hash: B256,
    pub claimed_block_hash: B256,
    pub l1_origin_number: u64,
    pub l1_origin_hash: B256,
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
    pub transactions: Vec<CanonicalTransactionV3>,
    pub deposits: Vec<DepositRecordV1>,
    pub forced_calls: Vec<ForcedCallRecordV1>,
    pub withdrawals: Vec<WithdrawalRecordV3>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FaultProofBatchV3 {
    pub l2_chain_id: u64,
    pub l1_chain_id: u64,
    pub settlement_contract: Address,
    pub batch_number: u64,
    pub l2_start_block: u64,
    pub l2_end_block: u64,
    pub l1_origin_number: u64,
    pub l1_origin_hash: B256,
    pub config_version: u64,
    pub config_hash: B256,
    pub forced_queue_start: u64,
    pub forced_queue_end: u64,
    pub agreed_parent_block_hash: B256,
    pub agreed_pre_state_root: B256,
    pub claimed_post_state_root: B256,
    pub blocks: Vec<ExecutionBlockV3>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArtifactCommitmentsV3 {
    pub transactions_root: B256,
    pub transaction_count: u32,
    pub withdrawals_root: B256,
    pub withdrawal_count: u32,
    pub forced_transactions_root: B256,
    pub forced_transaction_count: u32,
}

pub fn encode_fault_proof_batch_v3(batch: &FaultProofBatchV3) -> Result<Vec<u8>, TeQoinError> {
    validate_fault_proof_batch_v3(batch)?;
    let mut out = Vec::new();
    out.extend_from_slice(&FP_CODEC_MAGIC_V3);
    out.push(FP_CODEC_VERSION_V3);
    out.push(DERIVATION_VERSION_V1);
    put_u64(&mut out, batch.l2_chain_id);
    put_u64(&mut out, batch.l1_chain_id);
    put_address(&mut out, batch.settlement_contract);
    put_u64(&mut out, batch.batch_number);
    put_u64(&mut out, batch.l2_start_block);
    put_u64(&mut out, batch.l2_end_block);
    put_u64(&mut out, batch.l1_origin_number);
    put_b256(&mut out, batch.l1_origin_hash);
    put_u64(&mut out, batch.config_version);
    put_b256(&mut out, batch.config_hash);
    put_u64(&mut out, batch.forced_queue_start);
    put_u64(&mut out, batch.forced_queue_end);
    put_b256(&mut out, batch.agreed_parent_block_hash);
    put_b256(&mut out, batch.agreed_pre_state_root);
    put_b256(&mut out, batch.claimed_post_state_root);
    put_u32_len(&mut out, batch.blocks.len())?;

    for block in &batch.blocks {
        encode_block(block, &mut out)?;
        if out.len() > MAX_FP_BATCH_SIZE_V3 {
            return Err(invalid("fault-proof V3 batch exceeds size limit"));
        }
    }
    Ok(out)
}

fn encode_block(block: &ExecutionBlockV3, out: &mut Vec<u8>) -> Result<(), TeQoinError> {
    put_u64(out, block.number);
    put_b256(out, block.parent_hash);
    put_b256(out, block.claimed_block_hash);
    put_u64(out, block.l1_origin_number);
    put_b256(out, block.l1_origin_hash);
    put_u64(out, block.timestamp);
    put_address(out, block.coinbase);
    put_u64(out, block.gas_limit);
    put_u64(out, block.claimed_gas_used);
    put_u256(out, block.base_fee_per_gas);
    put_b256(out, block.prev_randao);
    put_u16_len(out, block.extra_data.len())?;
    out.extend_from_slice(&block.extra_data);
    match block.parent_beacon_block_root {
        Some(root) => {
            out.push(1);
            put_b256(out, root);
        }
        None => out.push(0),
    }
    put_b256(out, block.claimed_transactions_root);
    put_b256(out, block.claimed_receipts_root);
    put_b256(out, block.claimed_logs_bloom_hash);
    put_b256(out, block.claimed_post_state_root);

    put_u32_len(out, block.transactions.len())?;
    for transaction in &block.transactions {
        out.push(transaction.kind as u8);
        put_bytes(out, &transaction.encoded)?;
    }

    put_u32_len(out, block.deposits.len())?;
    for deposit in &block.deposits {
        put_u32(out, deposit.transaction_index);
        put_u64(out, deposit.gas_limit);
        encode_source(&deposit.source, out);
        encode_deposit_message(&deposit.message, out);
        put_b256(out, deposit.deposit_id);
        put_b256(out, deposit.source_hash);
    }

    put_u32_len(out, block.forced_calls.len())?;
    for forced in &block.forced_calls {
        put_u32(out, forced.transaction_index);
        encode_source(&forced.source, out);
        put_u64(out, forced.queue_index);
        put_address(out, forced.enqueuer);
        put_address(out, forced.target);
        put_u64(out, forced.gas_limit);
        put_bytes(out, &forced.data)?;
        put_b256(out, forced.call_hash);
        put_b256(out, forced.source_hash);
        out.push(u8::from(forced.result.success));
        put_u64(out, forced.result.gas_used);
        put_b256(out, forced.result.return_data_hash);
    }

    put_u32_len(out, block.withdrawals.len())?;
    for withdrawal in &block.withdrawals {
        put_u32(out, withdrawal.transaction_index);
        put_u32(out, withdrawal.log_index);
        encode_withdrawal_message(&withdrawal.message, out);
    }
    Ok(())
}

fn encode_source(source: &L1SourcePositionV1, out: &mut Vec<u8>) {
    put_u64(out, source.block_number);
    put_u32(out, source.transaction_index);
    put_u32(out, source.log_index);
    put_b256(out, source.block_hash);
    put_b256(out, source.transaction_hash);
}

fn encode_deposit_message(message: &DepositMessageV1, out: &mut Vec<u8>) {
    put_u256(out, message.source_chain_id);
    put_u256(out, message.destination_chain_id);
    put_address(out, message.l1_bridge);
    put_address(out, message.l2_bridge);
    put_u256(out, message.nonce);
    put_address(out, message.l1_token);
    put_address(out, message.l2_token);
    put_address(out, message.from);
    put_address(out, message.to);
    put_u256(out, message.amount);
}

fn encode_withdrawal_message(message: &WithdrawalMessageV3, out: &mut Vec<u8>) {
    put_u256(out, message.source_chain_id);
    put_u256(out, message.destination_chain_id);
    put_address(out, message.l2_message_passer);
    put_address(out, message.l2_sender);
    put_address(out, message.l1_bridge);
    put_u256(out, message.nonce);
    put_address(out, message.token);
    put_address(out, message.from);
    put_address(out, message.to);
    put_u256(out, message.amount);
}

pub fn decode_fault_proof_batch_v3(data: &[u8]) -> Result<FaultProofBatchV3, TeQoinError> {
    if data.len() > MAX_FP_BATCH_SIZE_V3 {
        return Err(invalid("fault-proof V3 batch exceeds size limit"));
    }
    let mut reader = Reader::new(data);
    if reader.take(4)? != FP_CODEC_MAGIC_V3
        || reader.u8()? != FP_CODEC_VERSION_V3
        || reader.u8()? != DERIVATION_VERSION_V1
    {
        return Err(invalid(
            "unsupported fault-proof V3 codec or derivation version",
        ));
    }
    let l2_chain_id = reader.u64()?;
    let l1_chain_id = reader.u64()?;
    let settlement_contract = reader.address()?;
    let batch_number = reader.u64()?;
    let l2_start_block = reader.u64()?;
    let l2_end_block = reader.u64()?;
    let l1_origin_number = reader.u64()?;
    let l1_origin_hash = reader.b256()?;
    let config_version = reader.u64()?;
    let config_hash = reader.b256()?;
    let forced_queue_start = reader.u64()?;
    let forced_queue_end = reader.u64()?;
    let agreed_parent_block_hash = reader.b256()?;
    let agreed_pre_state_root = reader.b256()?;
    let claimed_post_state_root = reader.b256()?;
    let block_count = reader.bounded_count(MAX_FP_BLOCKS_V3, "block")?;
    if block_count == 0 {
        return Err(invalid("fault-proof V3 batch has no blocks"));
    }
    let mut blocks = Vec::with_capacity(block_count);
    for _ in 0..block_count {
        blocks.push(decode_block(&mut reader)?);
    }
    if !reader.finished() {
        return Err(invalid("trailing bytes in fault-proof V3 batch"));
    }
    let batch = FaultProofBatchV3 {
        l2_chain_id,
        l1_chain_id,
        settlement_contract,
        batch_number,
        l2_start_block,
        l2_end_block,
        l1_origin_number,
        l1_origin_hash,
        config_version,
        config_hash,
        forced_queue_start,
        forced_queue_end,
        agreed_parent_block_hash,
        agreed_pre_state_root,
        claimed_post_state_root,
        blocks,
    };
    validate_fault_proof_batch_v3(&batch)?;
    if encode_fault_proof_batch_v3(&batch)?.as_slice() != data {
        return Err(invalid("non-canonical fault-proof V3 encoding"));
    }
    Ok(batch)
}

fn decode_block(reader: &mut Reader<'_>) -> Result<ExecutionBlockV3, TeQoinError> {
    let number = reader.u64()?;
    let parent_hash = reader.b256()?;
    let claimed_block_hash = reader.b256()?;
    let l1_origin_number = reader.u64()?;
    let l1_origin_hash = reader.b256()?;
    let timestamp = reader.u64()?;
    let coinbase = reader.address()?;
    let gas_limit = reader.u64()?;
    let claimed_gas_used = reader.u64()?;
    let base_fee_per_gas = reader.u256()?;
    let prev_randao = reader.b256()?;
    let extra_length = reader.u16()? as usize;
    if extra_length > MAX_FP_EXTRA_DATA_V3 {
        return Err(invalid("V3 extra data exceeds consensus limit"));
    }
    let extra_data = reader.take(extra_length)?.to_vec();
    let parent_beacon_block_root = match reader.u8()? {
        0 => None,
        1 => Some(reader.b256()?),
        _ => return Err(invalid("invalid V3 beacon-root flag")),
    };
    let claimed_transactions_root = reader.b256()?;
    let claimed_receipts_root = reader.b256()?;
    let claimed_logs_bloom_hash = reader.b256()?;
    let claimed_post_state_root = reader.b256()?;

    let transaction_count = reader.bounded_count(MAX_FP_TRANSACTIONS_V3, "transaction")?;
    let mut transactions = Vec::with_capacity(transaction_count);
    for _ in 0..transaction_count {
        let kind = TransactionKindV3::try_from(reader.u8()?)?;
        let encoded = reader.bytes(super::MAX_TX_SIZE)?;
        transactions.push(CanonicalTransactionV3 { kind, encoded });
    }

    let deposit_count = reader.bounded_count(MAX_FP_DEPOSITS_V3, "deposit")?;
    let mut deposits = Vec::with_capacity(deposit_count);
    for _ in 0..deposit_count {
        deposits.push(DepositRecordV1 {
            transaction_index: reader.u32()?,
            gas_limit: reader.u64()?,
            source: decode_source(reader)?,
            message: decode_deposit_message(reader)?,
            deposit_id: reader.b256()?,
            source_hash: reader.b256()?,
        });
    }

    let forced_count = reader.bounded_count(MAX_FP_FORCED_CALLS_V3, "forced call")?;
    let mut forced_calls = Vec::with_capacity(forced_count);
    for _ in 0..forced_count {
        let transaction_index = reader.u32()?;
        let source = decode_source(reader)?;
        let queue_index = reader.u64()?;
        let enqueuer = reader.address()?;
        let target = reader.address()?;
        let gas_limit = reader.u64()?;
        let data = reader.bytes(teqoin_commitments::MAX_L1_ORIGIN_DATA_BYTES_V1)?;
        let call_hash = reader.b256()?;
        let source_hash = reader.b256()?;
        let success = match reader.u8()? {
            0 => false,
            1 => true,
            _ => return Err(invalid("invalid forced-result status")),
        };
        let gas_used = reader.u64()?;
        let return_data_hash = reader.b256()?;
        forced_calls.push(ForcedCallRecordV1 {
            transaction_index,
            source,
            queue_index,
            enqueuer,
            target,
            gas_limit,
            data,
            call_hash,
            source_hash,
            result: ForcedExecutionResultV1 {
                success,
                gas_used,
                return_data_hash,
            },
        });
    }

    let withdrawal_count = reader.bounded_count(MAX_FP_WITHDRAWALS_V3, "withdrawal")?;
    let mut withdrawals = Vec::with_capacity(withdrawal_count);
    for _ in 0..withdrawal_count {
        withdrawals.push(WithdrawalRecordV3 {
            transaction_index: reader.u32()?,
            log_index: reader.u32()?,
            message: decode_withdrawal_message(reader)?,
        });
    }

    Ok(ExecutionBlockV3 {
        number,
        parent_hash,
        claimed_block_hash,
        l1_origin_number,
        l1_origin_hash,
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
        claimed_post_state_root,
        transactions,
        deposits,
        forced_calls,
        withdrawals,
    })
}

fn decode_source(reader: &mut Reader<'_>) -> Result<L1SourcePositionV1, TeQoinError> {
    Ok(L1SourcePositionV1 {
        block_number: reader.u64()?,
        transaction_index: reader.u32()?,
        log_index: reader.u32()?,
        block_hash: reader.b256()?,
        transaction_hash: reader.b256()?,
    })
}

fn decode_deposit_message(reader: &mut Reader<'_>) -> Result<DepositMessageV1, TeQoinError> {
    Ok(DepositMessageV1 {
        source_chain_id: reader.u256()?,
        destination_chain_id: reader.u256()?,
        l1_bridge: reader.address()?,
        l2_bridge: reader.address()?,
        nonce: reader.u256()?,
        l1_token: reader.address()?,
        l2_token: reader.address()?,
        from: reader.address()?,
        to: reader.address()?,
        amount: reader.u256()?,
    })
}

fn decode_withdrawal_message(reader: &mut Reader<'_>) -> Result<WithdrawalMessageV3, TeQoinError> {
    Ok(WithdrawalMessageV3 {
        source_chain_id: reader.u256()?,
        destination_chain_id: reader.u256()?,
        l2_message_passer: reader.address()?,
        l2_sender: reader.address()?,
        l1_bridge: reader.address()?,
        nonce: reader.u256()?,
        token: reader.address()?,
        from: reader.address()?,
        to: reader.address()?,
        amount: reader.u256()?,
    })
}

pub fn validate_fault_proof_batch_v3(batch: &FaultProofBatchV3) -> Result<(), TeQoinError> {
    if batch.l1_chain_id == 0 || batch.l2_chain_id == 0 {
        return Err(invalid("missing V3 chain identity"));
    }
    if batch.settlement_contract.is_zero()
        || batch.l1_origin_hash.is_zero()
        || batch.config_hash.is_zero()
        || batch.agreed_parent_block_hash.is_zero()
        || batch.agreed_pre_state_root.is_zero()
        || batch.claimed_post_state_root.is_zero()
    {
        return Err(invalid("missing V3 commitment field"));
    }
    if batch.batch_number == 0
        || batch.blocks.is_empty()
        || batch.blocks.len() > MAX_FP_BLOCKS_V3
        || batch.l2_start_block > batch.l2_end_block
        || batch.blocks.first().map(|block| block.number) != Some(batch.l2_start_block)
        || batch.blocks.last().map(|block| block.number) != Some(batch.l2_end_block)
    {
        return Err(invalid("invalid V3 batch range"));
    }
    if batch.forced_queue_end < batch.forced_queue_start
        || batch.forced_queue_end - batch.forced_queue_start > MAX_FP_FORCED_CALLS_V3 as u64
    {
        return Err(invalid("invalid V3 forced queue range"));
    }

    let mut expected_number = batch.l2_start_block;
    let mut expected_parent = batch.agreed_parent_block_hash;
    let mut previous_origin: Option<(u64, B256)> = None;
    let mut previous_timestamp: Option<u64> = None;
    let mut transaction_count = 0usize;
    let mut withdrawal_count = 0usize;
    let mut deposit_count = 0usize;
    let mut forced_count = 0usize;
    let mut expected_forced_queue = batch.forced_queue_start;
    let mut previous_deposit_source: Option<(u64, u32, u32)> = None;
    let mut previous_forced_source: Option<(u64, u32, u32)> = None;
    let mut previous_withdrawal_source: Option<(u32, u32)> = None;
    let mut deposit_ids = HashSet::new();
    let mut source_hashes = HashSet::new();

    for (block_position, block) in batch.blocks.iter().enumerate() {
        validate_block_claims(
            block,
            expected_number,
            expected_parent,
            previous_origin,
            previous_timestamp,
        )?;
        let block_tx_start = transaction_count;
        transaction_count = transaction_count
            .checked_add(block.transactions.len())
            .ok_or_else(|| invalid("V3 transaction count overflow"))?;
        if transaction_count > MAX_FP_TRANSACTIONS_V3 {
            return Err(invalid("V3 transaction count exceeds limit"));
        }
        validate_transaction_phases(block, block_position)?;

        deposit_count = deposit_count
            .checked_add(block.deposits.len())
            .ok_or_else(|| invalid("V3 deposit count overflow"))?;
        if deposit_count > MAX_FP_DEPOSITS_V3 {
            return Err(invalid("V3 deposit count exceeds limit"));
        }
        for (local_record_index, deposit) in block.deposits.iter().enumerate() {
            let expected_index = block_tx_start + local_record_index;
            if deposit.transaction_index as usize != expected_index {
                return Err(invalid("V3 deposit transaction index mismatch"));
            }
            validate_source_position(&deposit.source, block.l1_origin_number)?;
            let source_order = source_order(&deposit.source);
            if previous_deposit_source.is_some_and(|previous| source_order <= previous) {
                return Err(invalid("V3 deposit L1 source order is not strict"));
            }
            previous_deposit_source = Some(source_order);
            validate_deposit_record(
                batch,
                block,
                deposit,
                &block.transactions[local_record_index],
            )?;
            if !deposit_ids.insert(deposit.deposit_id) || !source_hashes.insert(deposit.source_hash)
            {
                return Err(invalid("duplicate V3 deposit identity or source"));
            }
        }

        forced_count = forced_count
            .checked_add(block.forced_calls.len())
            .ok_or_else(|| invalid("V3 forced count overflow"))?;
        if forced_count > MAX_FP_FORCED_CALLS_V3 {
            return Err(invalid("V3 forced count exceeds limit"));
        }
        for (forced_position, forced) in block.forced_calls.iter().enumerate() {
            let local_index = block.deposits.len() + forced_position;
            let expected_index = block_tx_start + local_index;
            if forced.transaction_index as usize != expected_index
                || forced.queue_index != expected_forced_queue
            {
                return Err(invalid("V3 forced call order/index mismatch"));
            }
            validate_source_position(&forced.source, block.l1_origin_number)?;
            let source_order = source_order(&forced.source);
            if previous_forced_source.is_some_and(|previous| source_order <= previous) {
                return Err(invalid("V3 forced L1 source order is not strict"));
            }
            previous_forced_source = Some(source_order);
            validate_forced_record(batch, forced, &block.transactions[local_index])?;
            if !source_hashes.insert(forced.source_hash) {
                return Err(invalid("duplicate V3 L1-origin source hash"));
            }
            expected_forced_queue = expected_forced_queue
                .checked_add(1)
                .ok_or_else(|| invalid("V3 forced queue overflow"))?;
        }

        withdrawal_count = withdrawal_count
            .checked_add(block.withdrawals.len())
            .ok_or_else(|| invalid("V3 withdrawal count overflow"))?;
        if withdrawal_count > MAX_FP_WITHDRAWALS_V3 {
            return Err(invalid("V3 withdrawal count exceeds limit"));
        }
        for withdrawal in &block.withdrawals {
            if withdrawal.transaction_index as usize >= transaction_count
                || (withdrawal.transaction_index as usize) < block_tx_start
            {
                return Err(invalid("V3 withdrawal transaction index outside block"));
            }
            withdrawal
                .message
                .validate()
                .map_err(commitment_error("invalid V3 withdrawal"))?;
            let source = (withdrawal.transaction_index, withdrawal.log_index);
            if previous_withdrawal_source.is_some_and(|previous| source <= previous) {
                return Err(invalid("V3 withdrawal source order is not strict"));
            }
            previous_withdrawal_source = Some(source);
        }

        expected_number = expected_number
            .checked_add(1)
            .ok_or_else(|| invalid("V3 block number overflow"))?;
        expected_parent = block.claimed_block_hash;
        previous_origin = Some((block.l1_origin_number, block.l1_origin_hash));
        previous_timestamp = Some(block.timestamp);
    }

    if batch.blocks.last().map(|block| block.l1_origin_number) != Some(batch.l1_origin_number)
        || batch.blocks.last().map(|block| block.l1_origin_hash) != Some(batch.l1_origin_hash)
        || batch
            .blocks
            .last()
            .map(|block| block.claimed_post_state_root)
            != Some(batch.claimed_post_state_root)
        || expected_forced_queue != batch.forced_queue_end
    {
        return Err(invalid("V3 terminal commitment mismatch"));
    }
    Ok(())
}

fn validate_block_claims(
    block: &ExecutionBlockV3,
    expected_number: u64,
    expected_parent: B256,
    previous_origin: Option<(u64, B256)>,
    previous_timestamp: Option<u64>,
) -> Result<(), TeQoinError> {
    if block.number != expected_number || block.parent_hash != expected_parent {
        return Err(invalid("V3 block number or parent linkage mismatch"));
    }
    if block.l1_origin_hash.is_zero()
        || previous_origin.is_some_and(|(number, hash)| {
            block.l1_origin_number < number
                || (block.l1_origin_number == number && block.l1_origin_hash != hash)
        })
    {
        return Err(invalid("V3 L1 origin regression or zero hash"));
    }
    if previous_timestamp.is_some_and(|timestamp| block.timestamp <= timestamp) {
        return Err(invalid("V3 block timestamp is not strictly increasing"));
    }
    if block.claimed_block_hash.is_zero()
        || block.claimed_transactions_root.is_zero()
        || block.claimed_receipts_root.is_zero()
        || block.claimed_logs_bloom_hash.is_zero()
        || block.claimed_post_state_root.is_zero()
    {
        return Err(invalid("missing V3 block claim"));
    }
    if block.gas_limit == 0 || block.claimed_gas_used > block.gas_limit {
        return Err(invalid("invalid V3 block gas claim"));
    }
    if block.extra_data.len() > MAX_FP_EXTRA_DATA_V3 {
        return Err(invalid("V3 extra data exceeds consensus limit"));
    }
    Ok(())
}

fn validate_transaction_phases(
    block: &ExecutionBlockV3,
    block_position: usize,
) -> Result<(), TeQoinError> {
    let mut phase = TransactionKindV3::Deposit;
    let mut deposit_transactions = 0usize;
    let mut forced_transactions = 0usize;
    for transaction in &block.transactions {
        if transaction.encoded.is_empty() || transaction.encoded.len() > super::MAX_TX_SIZE {
            return Err(invalid("invalid V3 serialized transaction length"));
        }
        match transaction.kind {
            TransactionKindV3::Deposit => {
                if phase != TransactionKindV3::Deposit {
                    return Err(invalid(
                        "V3 deposit appears after another transaction phase",
                    ));
                }
                deposit_transactions += 1;
            }
            TransactionKindV3::Forced => {
                if phase == TransactionKindV3::User || block_position != 0 {
                    return Err(invalid(
                        "V3 forced call appears outside first-block forced phase",
                    ));
                }
                phase = TransactionKindV3::Forced;
                forced_transactions += 1;
            }
            TransactionKindV3::User => {
                phase = TransactionKindV3::User;
                if transaction.encoded.first().copied()
                    == Some(teqoin_commitments::L1_ORIGIN_TRANSACTION_TYPE_V1)
                {
                    return Err(invalid(
                        "type-0x7e transaction mislabeled as user transaction",
                    ));
                }
            }
        }
    }
    if deposit_transactions != block.deposits.len()
        || forced_transactions != block.forced_calls.len()
    {
        return Err(invalid("V3 L1-origin transaction/record count mismatch"));
    }
    Ok(())
}

fn validate_source_position(
    source: &L1SourcePositionV1,
    block_origin: u64,
) -> Result<(), TeQoinError> {
    if source.block_number > block_origin
        || source.block_hash.is_zero()
        || source.transaction_hash.is_zero()
    {
        return Err(invalid("invalid V3 L1 source position"));
    }
    Ok(())
}

fn validate_deposit_record(
    batch: &FaultProofBatchV3,
    _block: &ExecutionBlockV3,
    deposit: &DepositRecordV1,
    transaction: &CanonicalTransactionV3,
) -> Result<(), TeQoinError> {
    if transaction.kind != TransactionKindV3::Deposit || deposit.gas_limit != DEPOSIT_GAS_LIMIT_V1 {
        return Err(invalid("invalid V3 deposit transaction kind or gas"));
    }
    deposit
        .message
        .validate()
        .map_err(commitment_error("invalid V3 deposit message"))?;
    if deposit.message.source_chain_id != U256::from(batch.l1_chain_id)
        || deposit.message.destination_chain_id != U256::from(batch.l2_chain_id)
        || deposit.message.l1_bridge != batch.settlement_contract
        || deposit.deposit_id != deposit.message.hash()
    {
        return Err(invalid("V3 deposit message context/hash mismatch"));
    }
    let source = DepositSourceV1 {
        l1_chain_id: U256::from(batch.l1_chain_id),
        l1_bridge: batch.settlement_contract,
        l1_block_hash: deposit.source.block_hash,
        l1_transaction_hash: deposit.source.transaction_hash,
        l1_log_index: U256::from(deposit.source.log_index),
        deposit_id: deposit.deposit_id,
    };
    if source
        .hash()
        .map_err(commitment_error("invalid V3 deposit source"))?
        != deposit.source_hash
    {
        return Err(invalid("V3 deposit source hash mismatch"));
    }
    let native = deposit.message.l1_token.is_zero();
    let expected = L1OriginTransactionV1 {
        source_hash: deposit.source_hash,
        from: system_depositor_v1(),
        to: deposit.message.l2_bridge,
        mint: if native {
            deposit.message.amount
        } else {
            U256::ZERO
        },
        value: if native {
            deposit.message.amount
        } else {
            U256::ZERO
        },
        gas_limit: deposit.gas_limit,
        data: deposit
            .message
            .process_deposit_calldata()
            .map_err(commitment_error("invalid V3 deposit calldata"))?,
    }
    .encode()
    .map_err(commitment_error("invalid V3 deposit transaction"))?;
    if transaction.encoded != expected {
        return Err(invalid("V3 derived deposit transaction mismatch"));
    }
    Ok(())
}

fn validate_forced_record(
    batch: &FaultProofBatchV3,
    forced: &ForcedCallRecordV1,
    transaction: &CanonicalTransactionV3,
) -> Result<(), TeQoinError> {
    if transaction.kind != TransactionKindV3::Forced
        || forced.gas_limit == 0
        || forced.result.gas_used > forced.gas_limit
    {
        return Err(invalid("invalid V3 forced transaction kind or gas"));
    }
    let call = ForcedCallV2 {
        l1_chain_id: U256::from(batch.l1_chain_id),
        l2_chain_id: U256::from(batch.l2_chain_id),
        settlement_contract: batch.settlement_contract,
        queue_index: U256::from(forced.queue_index),
        enqueuer: forced.enqueuer,
        target: forced.target,
        gas_limit: forced.gas_limit,
        data_hash: teqoin_merkle::keccak256(&forced.data),
    };
    call.validate()
        .map_err(commitment_error("invalid V3 forced call"))?;
    if call.hash() != forced.call_hash {
        return Err(invalid("V3 forced call hash mismatch"));
    }
    let source = ForcedSourceV1 {
        l1_chain_id: U256::from(batch.l1_chain_id),
        settlement_contract: batch.settlement_contract,
        l1_block_hash: forced.source.block_hash,
        l1_transaction_hash: forced.source.transaction_hash,
        l1_log_index: U256::from(forced.source.log_index),
        queue_index: U256::from(forced.queue_index),
        call_hash: forced.call_hash,
    };
    if source
        .hash()
        .map_err(commitment_error("invalid V3 forced source"))?
        != forced.source_hash
    {
        return Err(invalid("V3 forced source hash mismatch"));
    }
    let origin = L1OriginTransactionV1 {
        source_hash: forced.source_hash,
        from: forced.enqueuer,
        to: forced.target,
        mint: U256::ZERO,
        value: U256::ZERO,
        gas_limit: forced.gas_limit,
        data: forced.data.clone(),
    };
    let expected = origin
        .encode()
        .map_err(commitment_error("invalid V3 forced transaction"))?;
    if transaction.encoded != expected {
        return Err(invalid("V3 derived forced transaction mismatch"));
    }
    let result = ForcedResultV1 {
        l2_chain_id: U256::from(batch.l2_chain_id),
        batch_number: U256::from(batch.batch_number),
        queue_index: U256::from(forced.queue_index),
        source_hash: forced.source_hash,
        transaction_index: U256::from(forced.transaction_index),
        transaction_hash: origin
            .hash()
            .map_err(commitment_error("invalid V3 forced transaction hash"))?,
        success: forced.result.success,
        gas_used: U256::from(forced.result.gas_used),
        return_data_hash: forced.result.return_data_hash,
    };
    result
        .validate()
        .map_err(commitment_error("invalid V3 forced result"))?;
    Ok(())
}

pub fn artifact_commitments_v3(
    batch: &FaultProofBatchV3,
) -> Result<ArtifactCommitmentsV3, TeQoinError> {
    validate_fault_proof_batch_v3(batch)?;
    let transactions: Vec<Vec<u8>> = batch
        .blocks
        .iter()
        .flat_map(|block| {
            block
                .transactions
                .iter()
                .map(|transaction| transaction.encoded.clone())
        })
        .collect();
    let withdrawals: Vec<WithdrawalMessageV3> = batch
        .blocks
        .iter()
        .flat_map(|block| {
            block
                .withdrawals
                .iter()
                .map(|withdrawal| withdrawal.message.clone())
        })
        .collect();
    let forced_calls: Vec<ForcedCallV2> = batch
        .blocks
        .iter()
        .flat_map(|block| {
            block.forced_calls.iter().map(|forced| ForcedCallV2 {
                l1_chain_id: U256::from(batch.l1_chain_id),
                l2_chain_id: U256::from(batch.l2_chain_id),
                settlement_contract: batch.settlement_contract,
                queue_index: U256::from(forced.queue_index),
                enqueuer: forced.enqueuer,
                target: forced.target,
                gas_limit: forced.gas_limit,
                data_hash: teqoin_merkle::keccak256(&forced.data),
            })
        })
        .collect();
    Ok(ArtifactCommitmentsV3 {
        transactions_root: transactions_root_v1(
            U256::from(batch.l2_chain_id),
            U256::from(batch.batch_number),
            &transactions,
        )
        .map_err(commitment_error("V3 transaction commitment"))?,
        transaction_count: u32::try_from(transactions.len())
            .map_err(|_| invalid("V3 transaction count overflow"))?,
        withdrawals_root: withdrawals_root_v1(U256::from(batch.batch_number), &withdrawals)
            .map_err(commitment_error("V3 withdrawal commitment"))?,
        withdrawal_count: u32::try_from(withdrawals.len())
            .map_err(|_| invalid("V3 withdrawal count overflow"))?,
        forced_transactions_root: forced_range_root_v1(&forced_calls)
            .map_err(commitment_error("V3 forced commitment"))?,
        forced_transaction_count: u32::try_from(forced_calls.len())
            .map_err(|_| invalid("V3 forced count overflow"))?,
    })
}

fn source_order(source: &L1SourcePositionV1) -> (u64, u32, u32) {
    (
        source.block_number,
        source.transaction_index,
        source.log_index,
    )
}

fn commitment_error(context: &'static str) -> impl FnOnce(CommitmentError) -> TeQoinError {
    move |error| invalid(format!("{context}: {error}"))
}

fn invalid(message: impl Into<String>) -> TeQoinError {
    TeQoinError::InvalidInput(message.into())
}

fn put_u16_len(out: &mut Vec<u8>, value: usize) -> Result<(), TeQoinError> {
    let value = u16::try_from(value).map_err(|_| invalid("V3 u16 length overflow"))?;
    out.extend_from_slice(&value.to_be_bytes());
    Ok(())
}

fn put_u32_len(out: &mut Vec<u8>, value: usize) -> Result<(), TeQoinError> {
    let value = u32::try_from(value).map_err(|_| invalid("V3 u32 length overflow"))?;
    put_u32(out, value);
    Ok(())
}

fn put_u32(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_be_bytes());
}

fn put_u64(out: &mut Vec<u8>, value: u64) {
    out.extend_from_slice(&value.to_be_bytes());
}

fn put_u256(out: &mut Vec<u8>, value: U256) {
    out.extend_from_slice(&value.to_be_bytes::<32>());
}

fn put_b256(out: &mut Vec<u8>, value: B256) {
    out.extend_from_slice(value.as_slice());
}

fn put_address(out: &mut Vec<u8>, value: Address) {
    out.extend_from_slice(value.as_slice());
}

fn put_bytes(out: &mut Vec<u8>, value: &[u8]) -> Result<(), TeQoinError> {
    put_u32_len(out, value.len())?;
    out.extend_from_slice(value);
    Ok(())
}

struct Reader<'a> {
    data: &'a [u8],
    position: usize,
}

impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, position: 0 }
    }

    fn finished(&self) -> bool {
        self.position == self.data.len()
    }

    fn take(&mut self, length: usize) -> Result<&'a [u8], TeQoinError> {
        let end = self
            .position
            .checked_add(length)
            .ok_or_else(|| invalid("V3 decoder offset overflow"))?;
        if end > self.data.len() {
            return Err(invalid("truncated fault-proof V3 batch"));
        }
        let result = &self.data[self.position..end];
        self.position = end;
        Ok(result)
    }

    fn u8(&mut self) -> Result<u8, TeQoinError> {
        Ok(self.take(1)?[0])
    }

    fn u16(&mut self) -> Result<u16, TeQoinError> {
        Ok(u16::from_be_bytes(
            self.take(2)?
                .try_into()
                .map_err(|_| invalid("invalid V3 u16"))?,
        ))
    }

    fn u32(&mut self) -> Result<u32, TeQoinError> {
        Ok(u32::from_be_bytes(
            self.take(4)?
                .try_into()
                .map_err(|_| invalid("invalid V3 u32"))?,
        ))
    }

    fn u64(&mut self) -> Result<u64, TeQoinError> {
        Ok(u64::from_be_bytes(
            self.take(8)?
                .try_into()
                .map_err(|_| invalid("invalid V3 u64"))?,
        ))
    }

    fn u256(&mut self) -> Result<U256, TeQoinError> {
        Ok(U256::from_be_slice(self.take(32)?))
    }

    fn b256(&mut self) -> Result<B256, TeQoinError> {
        Ok(B256::from_slice(self.take(32)?))
    }

    fn address(&mut self) -> Result<Address, TeQoinError> {
        Ok(Address::from_slice(self.take(20)?))
    }

    fn bounded_count(&mut self, maximum: usize, kind: &str) -> Result<usize, TeQoinError> {
        let value = self.u32()? as usize;
        if value > maximum {
            return Err(invalid(format!("V3 {kind} count exceeds limit")));
        }
        Ok(value)
    }

    fn bytes(&mut self, maximum: usize) -> Result<Vec<u8>, TeQoinError> {
        let length = self.u32()? as usize;
        if length > maximum {
            return Err(invalid("V3 byte string exceeds limit"));
        }
        Ok(self.take(length)?.to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use teqoin_commitments::{
        DepositSourceV1, ForcedSourceV1, L1OriginTransactionV1, L1_ORIGIN_TRANSACTION_TYPE_V1,
    };
    use teqoin_merkle::keccak256;

    fn address(byte: u8) -> Address {
        Address::from([byte; 20])
    }

    fn hash(byte: u8) -> B256 {
        B256::from([byte; 32])
    }

    fn valid_batch() -> FaultProofBatchV3 {
        let l1_chain_id = 11_155_111u64;
        let l2_chain_id = 420_420u64;
        let settlement_contract = address(0x11);
        let l2_bridge = address(0x12);
        let deposit_message = DepositMessageV1 {
            source_chain_id: U256::from(l1_chain_id),
            destination_chain_id: U256::from(l2_chain_id),
            l1_bridge: settlement_contract,
            l2_bridge,
            nonce: U256::from(3u8),
            l1_token: Address::ZERO,
            l2_token: Address::ZERO,
            from: address(0x13),
            to: address(0x14),
            amount: U256::from(1_000_000u64),
        };
        let deposit_id = deposit_message.hash();
        let deposit_source = L1SourcePositionV1 {
            block_number: 40,
            transaction_index: 2,
            log_index: 1,
            block_hash: hash(0x21),
            transaction_hash: hash(0x22),
        };
        let deposit_source_hash = DepositSourceV1 {
            l1_chain_id: U256::from(l1_chain_id),
            l1_bridge: settlement_contract,
            l1_block_hash: deposit_source.block_hash,
            l1_transaction_hash: deposit_source.transaction_hash,
            l1_log_index: U256::from(deposit_source.log_index),
            deposit_id,
        }
        .hash()
        .unwrap();
        let deposit_gas_limit = 200_000;
        let deposit_transaction = L1OriginTransactionV1 {
            source_hash: deposit_source_hash,
            from: system_depositor_v1(),
            to: l2_bridge,
            mint: deposit_message.amount,
            value: deposit_message.amount,
            gas_limit: deposit_gas_limit,
            data: deposit_message.process_deposit_calldata().unwrap(),
        }
        .encode()
        .unwrap();

        let forced_data = vec![0xde, 0xad, 0xbe, 0xef];
        let forced_source = L1SourcePositionV1 {
            block_number: 41,
            transaction_index: 1,
            log_index: 0,
            block_hash: hash(0x23),
            transaction_hash: hash(0x24),
        };
        let forced_call = ForcedCallV2 {
            l1_chain_id: U256::from(l1_chain_id),
            l2_chain_id: U256::from(l2_chain_id),
            settlement_contract,
            queue_index: U256::from(7u8),
            enqueuer: address(0x15),
            target: address(0x16),
            gas_limit: 300_000,
            data_hash: keccak256(&forced_data),
        };
        let forced_call_hash = forced_call.hash();
        let forced_source_hash = ForcedSourceV1 {
            l1_chain_id: U256::from(l1_chain_id),
            settlement_contract,
            l1_block_hash: forced_source.block_hash,
            l1_transaction_hash: forced_source.transaction_hash,
            l1_log_index: U256::from(forced_source.log_index),
            queue_index: U256::from(7u8),
            call_hash: forced_call_hash,
        }
        .hash()
        .unwrap();
        let forced_transaction = L1OriginTransactionV1 {
            source_hash: forced_source_hash,
            from: forced_call.enqueuer,
            to: forced_call.target,
            mint: U256::ZERO,
            value: U256::ZERO,
            gas_limit: forced_call.gas_limit,
            data: forced_data.clone(),
        }
        .encode()
        .unwrap();

        let post_state_root = hash(0x35);
        let l1_origin_hash = hash(0x31);
        FaultProofBatchV3 {
            l2_chain_id,
            l1_chain_id,
            settlement_contract,
            batch_number: 9,
            l2_start_block: 100,
            l2_end_block: 100,
            l1_origin_number: 50,
            l1_origin_hash,
            config_version: 2,
            config_hash: hash(0x32),
            forced_queue_start: 7,
            forced_queue_end: 8,
            agreed_parent_block_hash: hash(0x33),
            agreed_pre_state_root: hash(0x34),
            claimed_post_state_root: post_state_root,
            blocks: vec![ExecutionBlockV3 {
                number: 100,
                parent_hash: hash(0x33),
                claimed_block_hash: hash(0x36),
                l1_origin_number: 50,
                l1_origin_hash,
                timestamp: 1_700_000_000,
                coinbase: address(0x17),
                gas_limit: 30_000_000,
                claimed_gas_used: 650_000,
                base_fee_per_gas: U256::from(1_000_000_000u64),
                prev_randao: hash(0x37),
                extra_data: b"teqoin-mainnet".to_vec(),
                parent_beacon_block_root: Some(hash(0x38)),
                claimed_transactions_root: hash(0x39),
                claimed_receipts_root: hash(0x3a),
                claimed_logs_bloom_hash: hash(0x3b),
                claimed_post_state_root: post_state_root,
                transactions: vec![
                    CanonicalTransactionV3 {
                        kind: TransactionKindV3::Deposit,
                        encoded: deposit_transaction,
                    },
                    CanonicalTransactionV3 {
                        kind: TransactionKindV3::Forced,
                        encoded: forced_transaction,
                    },
                    CanonicalTransactionV3 {
                        kind: TransactionKindV3::User,
                        encoded: vec![0x02, 0x01, 0x02, 0x03],
                    },
                ],
                deposits: vec![DepositRecordV1 {
                    transaction_index: 0,
                    gas_limit: deposit_gas_limit,
                    source: deposit_source,
                    message: deposit_message,
                    deposit_id,
                    source_hash: deposit_source_hash,
                }],
                forced_calls: vec![ForcedCallRecordV1 {
                    transaction_index: 1,
                    source: forced_source,
                    queue_index: 7,
                    enqueuer: forced_call.enqueuer,
                    target: forced_call.target,
                    gas_limit: forced_call.gas_limit,
                    data: forced_data,
                    call_hash: forced_call_hash,
                    source_hash: forced_source_hash,
                    result: ForcedExecutionResultV1 {
                        success: false,
                        gas_used: 275_000,
                        return_data_hash: keccak256(b"forced revert"),
                    },
                }],
                withdrawals: vec![WithdrawalRecordV3 {
                    transaction_index: 2,
                    log_index: 0,
                    message: WithdrawalMessageV3 {
                        source_chain_id: U256::from(l2_chain_id),
                        destination_chain_id: U256::from(l1_chain_id),
                        l2_message_passer: address(0x18),
                        l2_sender: address(0x19),
                        l1_bridge: settlement_contract,
                        nonce: U256::from(4u8),
                        token: Address::ZERO,
                        from: address(0x19),
                        to: address(0x1a),
                        amount: U256::from(20_000u64),
                    },
                }],
            }],
        }
    }

    fn two_block_batch() -> FaultProofBatchV3 {
        let mut batch = valid_batch();
        let first = &batch.blocks[0];
        let second_post_state = hash(0x45);
        let second = ExecutionBlockV3 {
            number: first.number + 1,
            parent_hash: first.claimed_block_hash,
            claimed_block_hash: hash(0x46),
            l1_origin_number: first.l1_origin_number,
            l1_origin_hash: first.l1_origin_hash,
            timestamp: first.timestamp + 5,
            coinbase: first.coinbase,
            gas_limit: first.gas_limit,
            claimed_gas_used: 21_000,
            base_fee_per_gas: first.base_fee_per_gas,
            prev_randao: hash(0x47),
            extra_data: Vec::new(),
            parent_beacon_block_root: Some(hash(0x48)),
            claimed_transactions_root: hash(0x49),
            claimed_receipts_root: hash(0x4a),
            claimed_logs_bloom_hash: hash(0x4b),
            claimed_post_state_root: second_post_state,
            transactions: vec![CanonicalTransactionV3 {
                kind: TransactionKindV3::User,
                encoded: vec![0x02, 0xaa],
            }],
            deposits: Vec::new(),
            forced_calls: Vec::new(),
            withdrawals: Vec::new(),
        };
        batch.l2_end_block = second.number;
        batch.claimed_post_state_root = second_post_state;
        batch.blocks.push(second);
        batch
    }

    fn assert_invalid<T>(result: Result<T, TeQoinError>, fragment: &str) {
        match result {
            Err(TeQoinError::InvalidInput(message)) => assert!(
                message.contains(fragment),
                "expected error containing {fragment:?}, got {message:?}"
            ),
            Err(error) => panic!("expected invalid-input error, got {error}"),
            Ok(_) => panic!("expected error containing {fragment:?}"),
        }
    }

    #[test]
    fn canonical_roundtrip_and_commitments() {
        let batch = valid_batch();
        let encoded = encode_fault_proof_batch_v3(&batch).unwrap();
        let decoded = decode_fault_proof_batch_v3(&encoded).unwrap();
        assert_eq!(decoded, batch);
        assert_eq!(encode_fault_proof_batch_v3(&decoded).unwrap(), encoded);

        let commitments = artifact_commitments_v3(&batch).unwrap();
        assert_eq!(commitments.transaction_count, 3);
        assert_eq!(commitments.withdrawal_count, 1);
        assert_eq!(commitments.forced_transaction_count, 1);
        assert_ne!(commitments.transactions_root, B256::ZERO);
        assert_ne!(commitments.withdrawals_root, B256::ZERO);
        assert_ne!(commitments.forced_transactions_root, B256::ZERO);
    }

    #[test]
    fn rejects_truncated_and_trailing_encodings() {
        let encoded = encode_fault_proof_batch_v3(&valid_batch()).unwrap();
        assert_invalid(
            decode_fault_proof_batch_v3(&encoded[..encoded.len() - 1]),
            "truncated",
        );
        let mut trailing = encoded;
        trailing.push(0);
        assert_invalid(decode_fault_proof_batch_v3(&trailing), "trailing bytes");
    }

    #[test]
    fn rejects_unknown_codec_and_derivation_versions() {
        let encoded = encode_fault_proof_batch_v3(&valid_batch()).unwrap();
        let mut bad_magic = encoded.clone();
        bad_magic[0] ^= 1;
        assert_invalid(decode_fault_proof_batch_v3(&bad_magic), "unsupported");

        let mut bad_codec = encoded.clone();
        bad_codec[4] = FP_CODEC_VERSION_V3 + 1;
        assert_invalid(decode_fault_proof_batch_v3(&bad_codec), "unsupported");

        let mut bad_derivation = encoded;
        bad_derivation[5] = DERIVATION_VERSION_V1 + 1;
        assert_invalid(decode_fault_proof_batch_v3(&bad_derivation), "unsupported");
    }

    #[test]
    fn rejects_block_number_and_parent_gaps() {
        let mut batch = two_block_batch();
        batch.blocks[1].number += 1;
        batch.l2_end_block += 1;
        assert_invalid(validate_fault_proof_batch_v3(&batch), "number or parent");

        let mut batch = two_block_batch();
        batch.blocks[1].parent_hash = hash(0xee);
        assert_invalid(validate_fault_proof_batch_v3(&batch), "number or parent");
    }

    #[test]
    fn rejects_l1_origin_hash_change_without_height_change() {
        let mut batch = two_block_batch();
        batch.blocks[1].l1_origin_hash = hash(0xee);
        batch.l1_origin_hash = hash(0xee);
        assert_invalid(
            validate_fault_proof_batch_v3(&batch),
            "L1 origin regression",
        );
    }

    #[test]
    fn rejects_non_increasing_block_timestamp() {
        let mut batch = two_block_batch();
        batch.blocks[1].timestamp = batch.blocks[0].timestamp;
        assert_invalid(validate_fault_proof_batch_v3(&batch), "timestamp");
    }

    #[test]
    fn rejects_deposit_identity_source_and_transaction_tampering() {
        let mut batch = valid_batch();
        batch.blocks[0].deposits[0].deposit_id = hash(0xee);
        assert_invalid(validate_fault_proof_batch_v3(&batch), "context/hash");

        let mut batch = valid_batch();
        batch.blocks[0].deposits[0].source_hash = hash(0xee);
        assert_invalid(validate_fault_proof_batch_v3(&batch), "source hash");

        let mut batch = valid_batch();
        batch.blocks[0].transactions[0].encoded.push(0);
        assert_invalid(validate_fault_proof_batch_v3(&batch), "derived deposit");
    }

    #[test]
    fn rejects_duplicate_deposit_identity() {
        let mut batch = valid_batch();
        let mut duplicate = batch.blocks[0].deposits[0].clone();
        duplicate.transaction_index = 1;
        duplicate.source.log_index += 1;
        duplicate.source_hash = DepositSourceV1 {
            l1_chain_id: U256::from(batch.l1_chain_id),
            l1_bridge: batch.settlement_contract,
            l1_block_hash: duplicate.source.block_hash,
            l1_transaction_hash: duplicate.source.transaction_hash,
            l1_log_index: U256::from(duplicate.source.log_index),
            deposit_id: duplicate.deposit_id,
        }
        .hash()
        .unwrap();
        let native = duplicate.message.l1_token.is_zero();
        let encoded = L1OriginTransactionV1 {
            source_hash: duplicate.source_hash,
            from: system_depositor_v1(),
            to: duplicate.message.l2_bridge,
            mint: if native {
                duplicate.message.amount
            } else {
                U256::ZERO
            },
            value: if native {
                duplicate.message.amount
            } else {
                U256::ZERO
            },
            gas_limit: duplicate.gas_limit,
            data: duplicate.message.process_deposit_calldata().unwrap(),
        }
        .encode()
        .unwrap();
        batch.blocks[0].transactions.insert(
            1,
            CanonicalTransactionV3 {
                kind: TransactionKindV3::Deposit,
                encoded,
            },
        );
        batch.blocks[0].deposits.push(duplicate);
        batch.blocks[0].forced_calls[0].transaction_index += 1;
        batch.blocks[0].withdrawals[0].transaction_index += 1;
        assert_invalid(
            validate_fault_proof_batch_v3(&batch),
            "duplicate V3 deposit",
        );
    }

    #[test]
    fn rejects_forced_queue_source_transaction_and_result_tampering() {
        let mut batch = valid_batch();
        batch.blocks[0].forced_calls[0].queue_index += 1;
        assert_invalid(validate_fault_proof_batch_v3(&batch), "order/index");

        let mut batch = valid_batch();
        batch.blocks[0].forced_calls[0].source_hash = hash(0xee);
        assert_invalid(validate_fault_proof_batch_v3(&batch), "source hash");

        let mut batch = valid_batch();
        batch.blocks[0].transactions[1].encoded.push(0);
        assert_invalid(validate_fault_proof_batch_v3(&batch), "derived forced");

        let mut batch = valid_batch();
        batch.blocks[0].forced_calls[0].result.gas_used =
            batch.blocks[0].forced_calls[0].gas_limit + 1;
        assert_invalid(validate_fault_proof_batch_v3(&batch), "kind or gas");
    }

    #[test]
    fn rejects_transaction_phase_reordering() {
        let mut batch = valid_batch();
        batch.blocks[0].transactions.swap(1, 2);
        assert_invalid(validate_fault_proof_batch_v3(&batch), "forced call appears");

        let mut batch = valid_batch();
        batch.blocks[0].transactions[2].encoded = vec![L1_ORIGIN_TRANSACTION_TYPE_V1, 0xc0];
        assert_invalid(validate_fault_proof_batch_v3(&batch), "mislabeled as user");
    }

    #[test]
    fn rejects_forced_transactions_outside_first_block() {
        let mut batch = two_block_batch();
        let forced_transaction = batch.blocks[0].transactions.remove(1);
        let forced_record = batch.blocks[0].forced_calls.remove(0);
        batch.blocks[0].transactions.remove(0);
        batch.blocks[0].deposits.clear();
        batch.blocks[0].withdrawals[0].transaction_index = 0;
        batch.blocks[1].transactions.insert(0, forced_transaction);
        batch.blocks[1].forced_calls.push(ForcedCallRecordV1 {
            transaction_index: 1,
            ..forced_record
        });
        assert_invalid(validate_fault_proof_batch_v3(&batch), "outside first-block");
    }

    #[test]
    fn rejects_withdrawal_source_reordering_and_out_of_block_index() {
        let mut batch = valid_batch();
        let duplicate = batch.blocks[0].withdrawals[0].clone();
        batch.blocks[0].withdrawals.push(duplicate);
        assert_invalid(validate_fault_proof_batch_v3(&batch), "source order");

        let mut batch = valid_batch();
        batch.blocks[0].withdrawals[0].transaction_index = 9;
        assert_invalid(validate_fault_proof_batch_v3(&batch), "outside block");
    }

    #[test]
    fn rejects_oversized_transaction_and_extra_data() {
        let mut batch = valid_batch();
        batch.blocks[0].transactions[2].encoded = vec![1; super::super::MAX_TX_SIZE + 1];
        assert_invalid(
            validate_fault_proof_batch_v3(&batch),
            "serialized transaction length",
        );

        let mut batch = valid_batch();
        batch.blocks[0].extra_data = vec![0; MAX_FP_EXTRA_DATA_V3 + 1];
        assert_invalid(validate_fault_proof_batch_v3(&batch), "extra data");
    }

    #[test]
    fn rejects_terminal_and_forced_range_mismatches() {
        let mut batch = valid_batch();
        batch.claimed_post_state_root = hash(0xee);
        assert_invalid(validate_fault_proof_batch_v3(&batch), "terminal commitment");

        let mut batch = valid_batch();
        batch.forced_queue_end += 1;
        assert_invalid(validate_fault_proof_batch_v3(&batch), "terminal commitment");
    }
}
