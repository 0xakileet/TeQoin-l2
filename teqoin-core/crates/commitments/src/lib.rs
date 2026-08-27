//! Canonical TeQoin mainnet commitment formats.
//!
//! All functions in this crate implement the static Solidity `abi.encode`
//! recipes in `mainnet-contracts/spec/COMMITMENTS.md`. Legacy testnet roots are
//! intentionally not re-exported from this crate.

use alloy_primitives::{Address, B256, U256};
use teqoin_merkle::{
    keccak256,
    mainnet::{hash_leaf_v1, MainnetMerkleTreeV1},
};
use thiserror::Error;

pub const TRANSACTION_PAYLOAD_DOMAIN_PREIMAGE_V1: &[u8] = b"TEQOIN_TRANSACTION_PAYLOAD_V1";
pub const WITHDRAWAL_MESSAGE_DOMAIN_PREIMAGE_V3: &[u8] = b"TEQOIN_WITHDRAWAL_MESSAGE_V3";
pub const WITHDRAWAL_LEAF_DOMAIN_PREIMAGE_V1: &[u8] = b"TEQOIN_WITHDRAWAL_LEAF_V1";
pub const DEPOSIT_MESSAGE_DOMAIN_PREIMAGE_V1: &[u8] = b"TEQOIN_DEPOSIT_MESSAGE_V1";
pub const DEPOSIT_SOURCE_DOMAIN_PREIMAGE_V1: &[u8] = b"TEQOIN_DEPOSIT_SOURCE_V1";
pub const FORCED_CALL_DOMAIN_PREIMAGE_V2: &[u8] = b"TEQOIN_FORCED_CALL_V2";
pub const FORCED_SOURCE_DOMAIN_PREIMAGE_V1: &[u8] = b"TEQOIN_FORCED_SOURCE_V1";
pub const FORCED_RANGE_DOMAIN_PREIMAGE_V1: &[u8] = b"TEQOIN_FORCED_RANGE_V1";
pub const FORCED_RESULT_DOMAIN_PREIMAGE_V1: &[u8] = b"TEQOIN_FORCED_RESULT_V1";
pub const TOKEN_PAIR_DOMAIN_PREIMAGE_V2: &[u8] = b"TEQOIN_TOKEN_PAIR_V2";
pub const BATCH_HEADER_DOMAIN_PREIMAGE_V5: &[u8] = b"TEQOIN_BATCH_HEADER_V5";
pub const BLOB_SET_DOMAIN_PREIMAGE_V1: &[u8] = b"TEQOIN_BLOB_SET_V1";
pub const BATCH_GENESIS_PREIMAGE_V5: &[u8] = b"TEQOIN_BATCH_GENESIS_V5";
pub const PROCESS_DEPOSIT_SIGNATURE_V1: &[u8] =
    b"processDeposit((uint256,uint256,address,address,uint256,address,address,address,address,uint256))";
pub const SUBMIT_BATCH_BLOB_SIGNATURE_V5: &[u8] = b"submitBatchBlob((uint256,uint256,address,uint256,uint256,uint256,uint256,bytes32,bytes32,bytes32,bytes32,bytes32,bytes32,bytes32,uint256,bytes32,uint256,uint256,uint256,bytes32,uint256,bytes32,uint256,uint256,bytes32,uint256,uint256,uint256,bytes32,bytes32,bytes32,uint256,uint256,uint256))";
pub const DEPOSIT_GAS_LIMIT_V1: u64 = 200_000;
pub const MIN_FORCED_CALL_GAS_V2: u64 = 21_000;
pub const MAX_FORCED_CALL_GAS_V2: u64 = 5_000_000;
pub const MAX_EXECUTION_TRACE_LENGTH_V1: u64 = 1u64 << 63;
pub const MAX_BLOBS_PER_BATCH_V1: usize = 6;
pub const MAX_DATA_BYTES_PER_BLOB_V1: usize = 126_976;
pub const MAX_CALLDATA_BATCH_BYTES_V1: usize = 120_000;
pub const MAX_UNCOMPRESSED_BATCH_BYTES_V1: usize = 16 * 1024 * 1024;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum CommitmentError {
    #[error("empty serialized transaction")]
    EmptyTransaction,
    #[error("zero chain id")]
    ZeroChainId,
    #[error("zero batch number")]
    ZeroBatchNumber,
    #[error("zero address in required field")]
    ZeroAddress,
    #[error("zero amount")]
    ZeroAmount,
    #[error("invalid token pair")]
    InvalidTokenPair,
    #[error("empty forced range")]
    EmptyForcedRange,
    #[error("invalid blob count")]
    InvalidBlobCount,
    #[error("invalid forced queue range")]
    InvalidForcedQueueRange,
    #[error("root/count mismatch")]
    RootCountMismatch,
    #[error("invalid block range")]
    InvalidBlockRange,
    #[error("invalid DA mode")]
    InvalidDaMode,
    #[error("zero source commitment")]
    ZeroSourceCommitment,
    #[error("zero result commitment")]
    ZeroResultCommitment,
    #[error("zero gas limit")]
    ZeroGasLimit,
    #[error("forced-call gas limit is outside protocol bounds")]
    InvalidForcedGasLimit,
    #[error("L1-origin transaction data exceeds limit")]
    L1OriginDataTooLarge,
    #[error("invalid L1-origin transaction encoding")]
    InvalidL1OriginEncoding,
    #[error("invalid Batch Header V5 calldata")]
    InvalidBatchCalldata,
    #[error("missing required Batch Header V5 commitment")]
    MissingBatchCommitment,
    #[error("invalid Batch Header V5 execution trace")]
    InvalidExecutionTrace,
    #[error("invalid Batch Header V5 codec or compression version")]
    InvalidBatchVersion,
    #[error("invalid Batch Header V5 DA shape")]
    InvalidDaShape,
    #[error("Batch Header V5 DA size exceeds protocol limit")]
    DaSizeLimit,
    #[error("Merkle error: {0}")]
    Merkle(String),
}

#[inline]
pub fn transaction_payload_domain_v1() -> B256 {
    keccak256(TRANSACTION_PAYLOAD_DOMAIN_PREIMAGE_V1)
}

#[inline]
pub fn withdrawal_message_domain_v3() -> B256 {
    keccak256(WITHDRAWAL_MESSAGE_DOMAIN_PREIMAGE_V3)
}

#[inline]
pub fn withdrawal_leaf_domain_v1() -> B256 {
    keccak256(WITHDRAWAL_LEAF_DOMAIN_PREIMAGE_V1)
}

#[inline]
pub fn deposit_message_domain_v1() -> B256 {
    keccak256(DEPOSIT_MESSAGE_DOMAIN_PREIMAGE_V1)
}

#[inline]
pub fn deposit_source_domain_v1() -> B256 {
    keccak256(DEPOSIT_SOURCE_DOMAIN_PREIMAGE_V1)
}

#[inline]
pub fn forced_call_domain_v2() -> B256 {
    keccak256(FORCED_CALL_DOMAIN_PREIMAGE_V2)
}

#[inline]
pub fn forced_source_domain_v1() -> B256 {
    keccak256(FORCED_SOURCE_DOMAIN_PREIMAGE_V1)
}

#[inline]
pub fn forced_range_domain_v1() -> B256 {
    keccak256(FORCED_RANGE_DOMAIN_PREIMAGE_V1)
}

#[inline]
pub fn forced_result_domain_v1() -> B256 {
    keccak256(FORCED_RESULT_DOMAIN_PREIMAGE_V1)
}

#[inline]
pub fn token_pair_domain_v2() -> B256 {
    keccak256(TOKEN_PAIR_DOMAIN_PREIMAGE_V2)
}

#[inline]
pub fn batch_header_domain_v5() -> B256 {
    keccak256(BATCH_HEADER_DOMAIN_PREIMAGE_V5)
}

#[inline]
pub fn blob_set_domain_v1() -> B256 {
    keccak256(BLOB_SET_DOMAIN_PREIMAGE_V1)
}

#[inline]
pub fn batch_genesis_parent_v5() -> B256 {
    keccak256(BATCH_GENESIS_PREIMAGE_V5)
}

/// Cannon/Kona output-root V0 for the terminal L2 block.
///
/// This is the exact Solidity `abi.encode(bytes32(0), stateRoot,
/// messagePasserStorageRoot, latestBlockHash)` preimage used by
/// `LibBatchCommitment.outputRoot`.
pub fn output_root_v0(
    state_root: B256,
    message_passer_storage_root: B256,
    latest_block_hash: B256,
) -> Result<B256, CommitmentError> {
    if state_root.is_zero() || message_passer_storage_root.is_zero() || latest_block_hash.is_zero()
    {
        return Err(CommitmentError::MissingBatchCommitment);
    }
    let mut encoder = StaticAbi::with_words(4);
    encoder.b256(B256::ZERO);
    encoder.b256(state_root);
    encoder.b256(message_passer_storage_root);
    encoder.b256(latest_block_hash);
    Ok(encoder.hash())
}

#[inline]
pub fn system_depositor_v1() -> Address {
    Address::from_slice(&hex_literal_system_depositor())
}

const fn hex_literal_system_depositor() -> [u8; 20] {
    [
        0xde, 0xad, 0xde, 0xad, 0xde, 0xad, 0xde, 0xad, 0xde, 0xad, 0xde, 0xad, 0xde, 0xad, 0xde,
        0xad, 0xde, 0xad, 0x00, 0x01,
    ]
}

pub fn transaction_payload_hash_v1(
    l2_chain_id: U256,
    batch_number: U256,
    transaction_index: U256,
    serialized_transaction: &[u8],
) -> Result<B256, CommitmentError> {
    if l2_chain_id.is_zero() {
        return Err(CommitmentError::ZeroChainId);
    }
    if batch_number.is_zero() {
        return Err(CommitmentError::ZeroBatchNumber);
    }
    if serialized_transaction.is_empty() {
        return Err(CommitmentError::EmptyTransaction);
    }
    let mut encoder = StaticAbi::with_words(5);
    encoder.b256(transaction_payload_domain_v1());
    encoder.u256(l2_chain_id);
    encoder.u256(batch_number);
    encoder.u256(transaction_index);
    encoder.b256(keccak256(serialized_transaction));
    Ok(encoder.hash())
}

pub fn transaction_leaf_v1(
    l2_chain_id: U256,
    batch_number: U256,
    transaction_index: U256,
    serialized_transaction: &[u8],
) -> Result<B256, CommitmentError> {
    Ok(hash_leaf_v1(transaction_payload_hash_v1(
        l2_chain_id,
        batch_number,
        transaction_index,
        serialized_transaction,
    )?))
}

pub fn transactions_root_v1(
    l2_chain_id: U256,
    batch_number: U256,
    transactions: &[Vec<u8>],
) -> Result<B256, CommitmentError> {
    if transactions.is_empty() {
        return Ok(B256::ZERO);
    }
    let mut leaves = Vec::with_capacity(transactions.len());
    for (index, transaction) in transactions.iter().enumerate() {
        leaves.push(transaction_leaf_v1(
            l2_chain_id,
            batch_number,
            U256::from(index),
            transaction,
        )?);
    }
    MainnetMerkleTreeV1::from_leaf_hashes(leaves)
        .map(|tree| tree.root())
        .map_err(|error| CommitmentError::Merkle(error.to_string()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WithdrawalMessageV3 {
    pub source_chain_id: U256,
    pub destination_chain_id: U256,
    pub l2_message_passer: Address,
    pub l2_sender: Address,
    pub l1_bridge: Address,
    pub nonce: U256,
    pub token: Address,
    pub from: Address,
    pub to: Address,
    pub amount: U256,
}

impl WithdrawalMessageV3 {
    pub fn validate(&self) -> Result<(), CommitmentError> {
        if self.source_chain_id.is_zero() || self.destination_chain_id.is_zero() {
            return Err(CommitmentError::ZeroChainId);
        }
        if self.l2_message_passer.is_zero()
            || self.l2_sender.is_zero()
            || self.l1_bridge.is_zero()
            || self.from.is_zero()
            || self.to.is_zero()
        {
            return Err(CommitmentError::ZeroAddress);
        }
        if self.amount.is_zero() {
            return Err(CommitmentError::ZeroAmount);
        }
        Ok(())
    }

    pub fn hash(&self) -> B256 {
        let mut encoder = StaticAbi::with_words(11);
        encoder.b256(withdrawal_message_domain_v3());
        encoder.u256(self.source_chain_id);
        encoder.u256(self.destination_chain_id);
        encoder.address(self.l2_message_passer);
        encoder.address(self.l2_sender);
        encoder.address(self.l1_bridge);
        encoder.u256(self.nonce);
        encoder.address(self.token);
        encoder.address(self.from);
        encoder.address(self.to);
        encoder.u256(self.amount);
        encoder.hash()
    }

    pub fn leaf(
        &self,
        batch_number: U256,
        withdrawal_index: U256,
    ) -> Result<B256, CommitmentError> {
        if batch_number.is_zero() {
            return Err(CommitmentError::ZeroBatchNumber);
        }
        let mut encoder = StaticAbi::with_words(4);
        encoder.b256(withdrawal_leaf_domain_v1());
        encoder.b256(self.hash());
        encoder.u256(batch_number);
        encoder.u256(withdrawal_index);
        Ok(hash_leaf_v1(encoder.hash()))
    }
}

pub fn withdrawals_root_v1(
    batch_number: U256,
    withdrawals: &[WithdrawalMessageV3],
) -> Result<B256, CommitmentError> {
    if withdrawals.is_empty() {
        return Ok(B256::ZERO);
    }
    let mut leaves = Vec::with_capacity(withdrawals.len());
    for (index, withdrawal) in withdrawals.iter().enumerate() {
        leaves.push(withdrawal.leaf(batch_number, U256::from(index))?);
    }
    MainnetMerkleTreeV1::from_leaf_hashes(leaves)
        .map(|tree| tree.root())
        .map_err(|error| CommitmentError::Merkle(error.to_string()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DepositMessageV1 {
    pub source_chain_id: U256,
    pub destination_chain_id: U256,
    pub l1_bridge: Address,
    pub l2_bridge: Address,
    pub nonce: U256,
    pub l1_token: Address,
    pub l2_token: Address,
    pub from: Address,
    pub to: Address,
    pub amount: U256,
}

impl DepositMessageV1 {
    pub fn validate(&self) -> Result<(), CommitmentError> {
        if self.source_chain_id.is_zero() || self.destination_chain_id.is_zero() {
            return Err(CommitmentError::ZeroChainId);
        }
        if self.l1_bridge.is_zero()
            || self.l2_bridge.is_zero()
            || self.from.is_zero()
            || self.to.is_zero()
        {
            return Err(CommitmentError::ZeroAddress);
        }
        if self.amount.is_zero() {
            return Err(CommitmentError::ZeroAmount);
        }
        if self.l1_token.is_zero() != self.l2_token.is_zero() {
            return Err(CommitmentError::InvalidTokenPair);
        }
        Ok(())
    }

    pub fn hash(&self) -> B256 {
        let mut encoder = StaticAbi::with_words(11);
        encoder.b256(deposit_message_domain_v1());
        encoder.u256(self.source_chain_id);
        encoder.u256(self.destination_chain_id);
        encoder.address(self.l1_bridge);
        encoder.address(self.l2_bridge);
        encoder.u256(self.nonce);
        encoder.address(self.l1_token);
        encoder.address(self.l2_token);
        encoder.address(self.from);
        encoder.address(self.to);
        encoder.u256(self.amount);
        encoder.hash()
    }

    pub fn process_deposit_calldata(&self) -> Result<Vec<u8>, CommitmentError> {
        self.validate()?;
        let mut encoded = Vec::with_capacity(4 + 10 * 32);
        encoded.extend_from_slice(&keccak256(PROCESS_DEPOSIT_SIGNATURE_V1).as_slice()[..4]);
        let mut arguments = StaticAbi::with_words(10);
        arguments.u256(self.source_chain_id);
        arguments.u256(self.destination_chain_id);
        arguments.address(self.l1_bridge);
        arguments.address(self.l2_bridge);
        arguments.u256(self.nonce);
        arguments.address(self.l1_token);
        arguments.address(self.l2_token);
        arguments.address(self.from);
        arguments.address(self.to);
        arguments.u256(self.amount);
        encoded.extend_from_slice(&arguments.bytes);
        Ok(encoded)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DepositSourceV1 {
    pub l1_chain_id: U256,
    pub l1_bridge: Address,
    pub l1_block_hash: B256,
    pub l1_transaction_hash: B256,
    pub l1_log_index: U256,
    pub deposit_id: B256,
}

impl DepositSourceV1 {
    pub fn validate(&self) -> Result<(), CommitmentError> {
        if self.l1_chain_id.is_zero() {
            return Err(CommitmentError::ZeroChainId);
        }
        if self.l1_bridge.is_zero() {
            return Err(CommitmentError::ZeroAddress);
        }
        if self.l1_block_hash.is_zero()
            || self.l1_transaction_hash.is_zero()
            || self.deposit_id.is_zero()
        {
            return Err(CommitmentError::ZeroSourceCommitment);
        }
        Ok(())
    }

    pub fn hash(&self) -> Result<B256, CommitmentError> {
        self.validate()?;
        let mut encoder = StaticAbi::with_words(7);
        encoder.b256(deposit_source_domain_v1());
        encoder.u256(self.l1_chain_id);
        encoder.address(self.l1_bridge);
        encoder.b256(self.l1_block_hash);
        encoder.b256(self.l1_transaction_hash);
        encoder.u256(self.l1_log_index);
        encoder.b256(self.deposit_id);
        Ok(encoder.hash())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForcedCallV2 {
    pub l1_chain_id: U256,
    pub l2_chain_id: U256,
    pub settlement_contract: Address,
    pub queue_index: U256,
    pub enqueuer: Address,
    pub target: Address,
    pub gas_limit: u64,
    pub data_hash: B256,
}

impl ForcedCallV2 {
    pub fn validate(&self) -> Result<(), CommitmentError> {
        if self.l1_chain_id.is_zero() || self.l2_chain_id.is_zero() {
            return Err(CommitmentError::ZeroChainId);
        }
        if self.settlement_contract.is_zero() || self.enqueuer.is_zero() || self.target.is_zero() {
            return Err(CommitmentError::ZeroAddress);
        }
        if self.gas_limit < MIN_FORCED_CALL_GAS_V2 || self.gas_limit > MAX_FORCED_CALL_GAS_V2 {
            return Err(CommitmentError::InvalidForcedGasLimit);
        }
        Ok(())
    }

    pub fn hash(&self) -> B256 {
        let mut encoder = StaticAbi::with_words(9);
        encoder.b256(forced_call_domain_v2());
        encoder.u256(self.l1_chain_id);
        encoder.u256(self.l2_chain_id);
        encoder.address(self.settlement_contract);
        encoder.u256(self.queue_index);
        encoder.address(self.enqueuer);
        encoder.address(self.target);
        encoder.u256(U256::from(self.gas_limit));
        encoder.b256(self.data_hash);
        encoder.hash()
    }

    pub fn range_leaf(&self) -> B256 {
        let mut encoder = StaticAbi::with_words(3);
        encoder.b256(forced_range_domain_v1());
        encoder.u256(self.queue_index);
        encoder.b256(self.hash());
        hash_leaf_v1(encoder.hash())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForcedSourceV1 {
    pub l1_chain_id: U256,
    pub settlement_contract: Address,
    pub l1_block_hash: B256,
    pub l1_transaction_hash: B256,
    pub l1_log_index: U256,
    pub queue_index: U256,
    pub call_hash: B256,
}

impl ForcedSourceV1 {
    pub fn validate(&self) -> Result<(), CommitmentError> {
        if self.l1_chain_id.is_zero() {
            return Err(CommitmentError::ZeroChainId);
        }
        if self.settlement_contract.is_zero() {
            return Err(CommitmentError::ZeroAddress);
        }
        if self.l1_block_hash.is_zero()
            || self.l1_transaction_hash.is_zero()
            || self.call_hash.is_zero()
        {
            return Err(CommitmentError::ZeroSourceCommitment);
        }
        Ok(())
    }

    pub fn hash(&self) -> Result<B256, CommitmentError> {
        self.validate()?;
        let mut encoder = StaticAbi::with_words(8);
        encoder.b256(forced_source_domain_v1());
        encoder.u256(self.l1_chain_id);
        encoder.address(self.settlement_contract);
        encoder.b256(self.l1_block_hash);
        encoder.b256(self.l1_transaction_hash);
        encoder.u256(self.l1_log_index);
        encoder.u256(self.queue_index);
        encoder.b256(self.call_hash);
        Ok(encoder.hash())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForcedResultV1 {
    pub l2_chain_id: U256,
    pub batch_number: U256,
    pub queue_index: U256,
    pub source_hash: B256,
    pub transaction_index: U256,
    pub transaction_hash: B256,
    pub success: bool,
    pub gas_used: U256,
    pub return_data_hash: B256,
}

impl ForcedResultV1 {
    pub fn validate(&self) -> Result<(), CommitmentError> {
        if self.l2_chain_id.is_zero() {
            return Err(CommitmentError::ZeroChainId);
        }
        if self.batch_number.is_zero()
            || self.source_hash.is_zero()
            || self.transaction_hash.is_zero()
        {
            return Err(CommitmentError::ZeroResultCommitment);
        }
        Ok(())
    }

    pub fn hash(&self) -> Result<B256, CommitmentError> {
        self.validate()?;
        let mut encoder = StaticAbi::with_words(10);
        encoder.b256(forced_result_domain_v1());
        encoder.u256(self.l2_chain_id);
        encoder.u256(self.batch_number);
        encoder.u256(self.queue_index);
        encoder.b256(self.source_hash);
        encoder.u256(self.transaction_index);
        encoder.b256(self.transaction_hash);
        encoder.bool(self.success);
        encoder.u256(self.gas_used);
        encoder.b256(self.return_data_hash);
        Ok(encoder.hash())
    }
}

pub fn forced_range_root_v1(calls: &[ForcedCallV2]) -> Result<B256, CommitmentError> {
    if calls.is_empty() {
        return Ok(B256::ZERO);
    }
    for pair in calls.windows(2) {
        if pair[1].queue_index != pair[0].queue_index + U256::from(1u8) {
            return Err(CommitmentError::InvalidForcedQueueRange);
        }
    }
    let leaves = calls.iter().map(ForcedCallV2::range_leaf).collect();
    MainnetMerkleTreeV1::from_leaf_hashes(leaves)
        .map(|tree| tree.root())
        .map_err(|error| CommitmentError::Merkle(error.to_string()))
}

pub fn token_pair_salt_v2(
    l1_chain_id: U256,
    l2_chain_id: U256,
    l1_token: Address,
) -> Result<B256, CommitmentError> {
    if l1_chain_id.is_zero() || l2_chain_id.is_zero() {
        return Err(CommitmentError::ZeroChainId);
    }
    if l1_token.is_zero() {
        return Err(CommitmentError::ZeroAddress);
    }
    let mut encoder = StaticAbi::with_words(4);
    encoder.b256(token_pair_domain_v2());
    encoder.u256(l1_chain_id);
    encoder.u256(l2_chain_id);
    encoder.address(l1_token);
    Ok(encoder.hash())
}

pub fn create2_address(
    factory: Address,
    salt: B256,
    init_code_hash: B256,
) -> Result<Address, CommitmentError> {
    if factory.is_zero() || salt.is_zero() || init_code_hash.is_zero() {
        return Err(CommitmentError::ZeroAddress);
    }
    let mut preimage = Vec::with_capacity(85);
    preimage.push(0xff);
    preimage.extend_from_slice(factory.as_slice());
    preimage.extend_from_slice(salt.as_slice());
    preimage.extend_from_slice(init_code_hash.as_slice());
    let digest = keccak256(&preimage);
    Ok(Address::from_slice(&digest.as_slice()[12..]))
}

pub const L1_ORIGIN_TRANSACTION_TYPE_V1: u8 = 0x7e;
pub const MAX_L1_ORIGIN_DATA_BYTES_V1: usize = 128 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct L1OriginTransactionV1 {
    pub source_hash: B256,
    pub from: Address,
    pub to: Address,
    pub mint: U256,
    pub value: U256,
    pub gas_limit: u64,
    pub data: Vec<u8>,
}

impl L1OriginTransactionV1 {
    pub fn validate(&self) -> Result<(), CommitmentError> {
        if self.source_hash.is_zero() {
            return Err(CommitmentError::ZeroSourceCommitment);
        }
        if self.from.is_zero() || self.to.is_zero() {
            return Err(CommitmentError::ZeroAddress);
        }
        if self.gas_limit == 0 {
            return Err(CommitmentError::ZeroGasLimit);
        }
        if self.data.len() > MAX_L1_ORIGIN_DATA_BYTES_V1 {
            return Err(CommitmentError::L1OriginDataTooLarge);
        }
        Ok(())
    }

    pub fn encode(&self) -> Result<Vec<u8>, CommitmentError> {
        self.validate()?;
        let fields = [
            rlp_bytes(self.source_hash.as_slice()),
            rlp_bytes(self.from.as_slice()),
            rlp_bytes(self.to.as_slice()),
            rlp_u256(self.mint),
            rlp_u256(self.value),
            rlp_u256(U256::from(self.gas_limit)),
            rlp_bytes(&[]), // post-Regolith isSystemTransaction = false
            rlp_bytes(&self.data),
        ];
        let payload_len = fields.iter().map(Vec::len).sum();
        let mut encoded = Vec::with_capacity(1 + payload_len + 9);
        encoded.push(L1_ORIGIN_TRANSACTION_TYPE_V1);
        rlp_list_prefix(payload_len, &mut encoded);
        for field in fields {
            encoded.extend_from_slice(&field);
        }
        Ok(encoded)
    }

    pub fn hash(&self) -> Result<B256, CommitmentError> {
        Ok(keccak256(&self.encode()?))
    }

    pub fn decode(encoded: &[u8]) -> Result<Self, CommitmentError> {
        if encoded.first().copied() != Some(L1_ORIGIN_TRANSACTION_TYPE_V1) {
            return Err(CommitmentError::InvalidL1OriginEncoding);
        }
        let mut reader = RlpReader::new(&encoded[1..]);
        let list = reader.list_payload()?;
        if !reader.finished() {
            return Err(CommitmentError::InvalidL1OriginEncoding);
        }
        let mut fields = RlpReader::new(list);
        let source = fields.bytes()?;
        let from = fields.bytes()?;
        let to = fields.bytes()?;
        let mint = fields.uint()?;
        let value = fields.uint()?;
        let gas_limit = fields.uint()?;
        let system = fields.uint()?;
        let data = fields.bytes()?.to_vec();
        if !fields.finished()
            || source.len() != 32
            || from.len() != 20
            || to.len() != 20
            || system != U256::ZERO
            || gas_limit > U256::from(u64::MAX)
        {
            return Err(CommitmentError::InvalidL1OriginEncoding);
        }
        let transaction = Self {
            source_hash: B256::from_slice(source),
            from: Address::from_slice(from),
            to: Address::from_slice(to),
            mint,
            value,
            gas_limit: gas_limit.to::<u64>(),
            data,
        };
        transaction.validate()?;
        if transaction.encode()?.as_slice() != encoded {
            return Err(CommitmentError::InvalidL1OriginEncoding);
        }
        Ok(transaction)
    }
}

fn minimal_be_bytes(value: U256) -> Vec<u8> {
    if value.is_zero() {
        return Vec::new();
    }
    let full = value.to_be_bytes::<32>();
    full[full.iter().position(|byte| *byte != 0).unwrap()..].to_vec()
}

fn rlp_u256(value: U256) -> Vec<u8> {
    rlp_bytes(&minimal_be_bytes(value))
}

fn length_bytes(value: usize) -> Vec<u8> {
    let full = value.to_be_bytes();
    full[full.iter().position(|byte| *byte != 0).unwrap()..].to_vec()
}

fn rlp_bytes(value: &[u8]) -> Vec<u8> {
    if value.len() == 1 && value[0] < 0x80 {
        return value.to_vec();
    }
    let mut out = Vec::with_capacity(value.len() + 9);
    if value.len() <= 55 {
        out.push(0x80 + value.len() as u8);
    } else {
        let length = length_bytes(value.len());
        out.push(0xb7 + length.len() as u8);
        out.extend_from_slice(&length);
    }
    out.extend_from_slice(value);
    out
}

fn rlp_list_prefix(payload_len: usize, out: &mut Vec<u8>) {
    if payload_len <= 55 {
        out.push(0xc0 + payload_len as u8);
    } else {
        let length = length_bytes(payload_len);
        out.push(0xf7 + length.len() as u8);
        out.extend_from_slice(&length);
    }
}

struct RlpReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> RlpReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn finished(&self) -> bool {
        self.pos == self.data.len()
    }

    fn take(&mut self, length: usize) -> Result<&'a [u8], CommitmentError> {
        let end = self
            .pos
            .checked_add(length)
            .ok_or(CommitmentError::InvalidL1OriginEncoding)?;
        if end > self.data.len() {
            return Err(CommitmentError::InvalidL1OriginEncoding);
        }
        let result = &self.data[self.pos..end];
        self.pos = end;
        Ok(result)
    }

    fn length(&mut self, length_of_length: usize) -> Result<usize, CommitmentError> {
        if length_of_length == 0 || length_of_length > core::mem::size_of::<usize>() {
            return Err(CommitmentError::InvalidL1OriginEncoding);
        }
        let raw = self.take(length_of_length)?;
        if raw[0] == 0 {
            return Err(CommitmentError::InvalidL1OriginEncoding);
        }
        let mut value = 0usize;
        for byte in raw {
            value = value
                .checked_mul(256)
                .and_then(|current| current.checked_add(*byte as usize))
                .ok_or(CommitmentError::InvalidL1OriginEncoding)?;
        }
        Ok(value)
    }

    fn bytes(&mut self) -> Result<&'a [u8], CommitmentError> {
        let prefix = *self
            .take(1)?
            .first()
            .ok_or(CommitmentError::InvalidL1OriginEncoding)?;
        match prefix {
            0x00..=0x7f => Ok(&self.data[self.pos - 1..self.pos]),
            0x80..=0xb7 => {
                let length = (prefix - 0x80) as usize;
                let value = self.take(length)?;
                if length == 1 && value[0] < 0x80 {
                    return Err(CommitmentError::InvalidL1OriginEncoding);
                }
                Ok(value)
            }
            0xb8..=0xbf => {
                let length = self.length((prefix - 0xb7) as usize)?;
                if length <= 55 {
                    return Err(CommitmentError::InvalidL1OriginEncoding);
                }
                self.take(length)
            }
            _ => Err(CommitmentError::InvalidL1OriginEncoding),
        }
    }

    fn uint(&mut self) -> Result<U256, CommitmentError> {
        let value = self.bytes()?;
        if value.len() > 32 || (!value.is_empty() && value[0] == 0) {
            return Err(CommitmentError::InvalidL1OriginEncoding);
        }
        Ok(U256::from_be_slice(value))
    }

    fn list_payload(&mut self) -> Result<&'a [u8], CommitmentError> {
        let prefix = *self
            .take(1)?
            .first()
            .ok_or(CommitmentError::InvalidL1OriginEncoding)?;
        match prefix {
            0xc0..=0xf7 => self.take((prefix - 0xc0) as usize),
            0xf8..=0xff => {
                let length = self.length((prefix - 0xf7) as usize)?;
                if length <= 55 {
                    return Err(CommitmentError::InvalidL1OriginEncoding);
                }
                self.take(length)
            }
            _ => Err(CommitmentError::InvalidL1OriginEncoding),
        }
    }
}

pub fn blob_set_commitment_v1(versioned_hashes: &[B256]) -> Result<B256, CommitmentError> {
    if versioned_hashes.is_empty() || versioned_hashes.len() > 6 {
        return Err(CommitmentError::InvalidBlobCount);
    }
    // abi.encode(bytes32 domain, uint256 count, bytes32[] hashes)
    let mut encoded = Vec::with_capacity((4 + versioned_hashes.len()) * 32);
    encoded.extend_from_slice(blob_set_domain_v1().as_slice());
    encoded.extend_from_slice(&U256::from(versioned_hashes.len()).to_be_bytes::<32>());
    encoded.extend_from_slice(&U256::from(96).to_be_bytes::<32>());
    encoded.extend_from_slice(&U256::from(versioned_hashes.len()).to_be_bytes::<32>());
    for hash in versioned_hashes {
        encoded.extend_from_slice(hash.as_slice());
    }
    Ok(keccak256(&encoded))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchHeaderV5 {
    pub l2_chain_id: U256,
    pub l1_chain_id: U256,
    pub settlement_contract: Address,
    pub batch_number: U256,
    pub l2_start_block: U256,
    pub l2_end_block: U256,
    pub l1_origin_number: U256,
    pub l1_origin_hash: B256,
    pub parent_batch_hash: B256,
    pub pre_state_root: B256,
    pub post_state_root: B256,
    pub l2_end_block_hash: B256,
    pub l2_message_passer_storage_root: B256,
    pub transactions_root: B256,
    pub transaction_count: U256,
    pub withdrawals_root: B256,
    pub withdrawal_count: U256,
    pub forced_queue_start: U256,
    pub forced_transactions_consumed: U256,
    pub forced_transactions_root: B256,
    pub forced_transaction_count: U256,
    pub execution_trace_root: B256,
    pub trace_length: U256,
    pub config_version: U256,
    pub config_hash: B256,
    pub codec_version: U256,
    pub compression_version: U256,
    pub da_mode: U256,
    pub da_commitment: B256,
    pub compressed_data_hash: B256,
    pub uncompressed_data_hash: B256,
    pub compressed_byte_size: U256,
    pub uncompressed_byte_size: U256,
    pub da_blob_count: U256,
}

impl BatchHeaderV5 {
    pub fn validate_shape(&self) -> Result<(), CommitmentError> {
        if self.l2_chain_id.is_zero() || self.l1_chain_id.is_zero() {
            return Err(CommitmentError::ZeroChainId);
        }
        if self.settlement_contract.is_zero() {
            return Err(CommitmentError::ZeroAddress);
        }
        if self.batch_number.is_zero() {
            return Err(CommitmentError::ZeroBatchNumber);
        }
        if self.l1_origin_hash.is_zero()
            || self.parent_batch_hash.is_zero()
            || self.pre_state_root.is_zero()
            || self.post_state_root.is_zero()
            || self.l2_end_block_hash.is_zero()
            || self.l2_message_passer_storage_root.is_zero()
            || self.config_hash.is_zero()
        {
            return Err(CommitmentError::MissingBatchCommitment);
        }
        if self.execution_trace_root.is_zero()
            || self.trace_length.is_zero()
            || self.trace_length > U256::from(MAX_EXECUTION_TRACE_LENGTH_V1)
        {
            return Err(CommitmentError::InvalidExecutionTrace);
        }
        if self.config_version.is_zero() || self.codec_version.is_zero() {
            return Err(CommitmentError::InvalidBatchVersion);
        }
        if self.l2_end_block < self.l2_start_block {
            return Err(CommitmentError::InvalidBlockRange);
        }
        if (self.transactions_root.is_zero()) != self.transaction_count.is_zero()
            || (self.withdrawals_root.is_zero()) != self.withdrawal_count.is_zero()
            || (self.forced_transactions_root.is_zero()) != self.forced_transaction_count.is_zero()
        {
            return Err(CommitmentError::RootCountMismatch);
        }
        let expected_forced_count = self
            .forced_transactions_consumed
            .checked_sub(self.forced_queue_start)
            .ok_or(CommitmentError::InvalidForcedQueueRange)?;
        if expected_forced_count != self.forced_transaction_count {
            return Err(CommitmentError::InvalidForcedQueueRange);
        }
        if self.da_mode > U256::from(2u8) {
            return Err(CommitmentError::InvalidDaMode);
        }
        if self.da_mode.is_zero() {
            if !self.da_commitment.is_zero()
                || !self.compressed_data_hash.is_zero()
                || !self.uncompressed_data_hash.is_zero()
                || !self.compressed_byte_size.is_zero()
                || !self.uncompressed_byte_size.is_zero()
                || !self.da_blob_count.is_zero()
                || !self.compression_version.is_zero()
            {
                return Err(CommitmentError::InvalidDaShape);
            }
            return Ok(());
        }
        if self.compression_version.is_zero()
            || self.da_commitment.is_zero()
            || self.compressed_data_hash.is_zero()
            || self.uncompressed_data_hash.is_zero()
            || self.compressed_byte_size.is_zero()
            || self.uncompressed_byte_size.is_zero()
        {
            return Err(CommitmentError::InvalidDaShape);
        }
        if self.uncompressed_byte_size > U256::from(MAX_UNCOMPRESSED_BATCH_BYTES_V1) {
            return Err(CommitmentError::DaSizeLimit);
        }
        if self.da_mode == U256::from(1u8) {
            if !self.da_blob_count.is_zero() || self.da_commitment != self.compressed_data_hash {
                return Err(CommitmentError::InvalidDaShape);
            }
            if self.compressed_byte_size > U256::from(MAX_CALLDATA_BATCH_BYTES_V1) {
                return Err(CommitmentError::DaSizeLimit);
            }
            return Ok(());
        }
        if self.da_blob_count.is_zero() || self.da_blob_count > U256::from(MAX_BLOBS_PER_BATCH_V1) {
            return Err(CommitmentError::InvalidBlobCount);
        }
        let maximum_blob_bytes = self.da_blob_count * U256::from(MAX_DATA_BYTES_PER_BLOB_V1);
        if self.compressed_byte_size > maximum_blob_bytes {
            return Err(CommitmentError::DaSizeLimit);
        }
        Ok(())
    }

    pub fn hash(&self) -> B256 {
        let mut encoder = StaticAbi::with_words(35);
        encoder.b256(batch_header_domain_v5());
        encoder.u256(self.l2_chain_id);
        encoder.u256(self.l1_chain_id);
        encoder.address(self.settlement_contract);
        encoder.u256(self.batch_number);
        encoder.u256(self.l2_start_block);
        encoder.u256(self.l2_end_block);
        encoder.u256(self.l1_origin_number);
        encoder.b256(self.l1_origin_hash);
        encoder.b256(self.parent_batch_hash);
        encoder.b256(self.pre_state_root);
        encoder.b256(self.post_state_root);
        encoder.b256(self.l2_end_block_hash);
        encoder.b256(self.l2_message_passer_storage_root);
        encoder.b256(self.transactions_root);
        encoder.u256(self.transaction_count);
        encoder.b256(self.withdrawals_root);
        encoder.u256(self.withdrawal_count);
        encoder.u256(self.forced_queue_start);
        encoder.u256(self.forced_transactions_consumed);
        encoder.b256(self.forced_transactions_root);
        encoder.u256(self.forced_transaction_count);
        encoder.b256(self.execution_trace_root);
        encoder.u256(self.trace_length);
        encoder.u256(self.config_version);
        encoder.b256(self.config_hash);
        encoder.u256(self.codec_version);
        encoder.u256(self.compression_version);
        encoder.u256(self.da_mode);
        encoder.b256(self.da_commitment);
        encoder.b256(self.compressed_data_hash);
        encoder.b256(self.uncompressed_data_hash);
        encoder.u256(self.compressed_byte_size);
        encoder.u256(self.uncompressed_byte_size);
        encoder.u256(self.da_blob_count);
        encoder.hash()
    }

    pub fn output_root(&self) -> Result<B256, CommitmentError> {
        output_root_v0(
            self.post_state_root,
            self.l2_message_passer_storage_root,
            self.l2_end_block_hash,
        )
    }

    /// Canonical calldata for `SequencerFacet.submitBatchBlob(BatchHeader)`.
    pub fn submit_blob_calldata(&self) -> Result<Vec<u8>, CommitmentError> {
        self.validate_shape()?;
        let mut calldata = Vec::with_capacity(4 + 32 * 34);
        calldata.extend_from_slice(&keccak256(SUBMIT_BATCH_BLOB_SIGNATURE_V5).as_slice()[..4]);
        let mut encoder = StaticAbi::with_words(34);
        encode_batch_header_words(self, &mut encoder);
        calldata.extend_from_slice(&encoder.bytes);
        Ok(calldata)
    }
}

pub fn decode_submit_batch_blob_calldata_v5(
    calldata: &[u8],
) -> Result<BatchHeaderV5, CommitmentError> {
    if calldata.len() != 4 + 32 * 34
        || calldata[..4] != keccak256(SUBMIT_BATCH_BLOB_SIGNATURE_V5).as_slice()[..4]
    {
        return Err(CommitmentError::InvalidBatchCalldata);
    }
    let mut words = calldata[4..].chunks_exact(32);
    let mut next = || words.next().ok_or(CommitmentError::InvalidBatchCalldata);
    let header = BatchHeaderV5 {
        l2_chain_id: U256::from_be_slice(next()?),
        l1_chain_id: U256::from_be_slice(next()?),
        settlement_contract: decode_address_word(next()?)?,
        batch_number: U256::from_be_slice(next()?),
        l2_start_block: U256::from_be_slice(next()?),
        l2_end_block: U256::from_be_slice(next()?),
        l1_origin_number: U256::from_be_slice(next()?),
        l1_origin_hash: B256::from_slice(next()?),
        parent_batch_hash: B256::from_slice(next()?),
        pre_state_root: B256::from_slice(next()?),
        post_state_root: B256::from_slice(next()?),
        l2_end_block_hash: B256::from_slice(next()?),
        l2_message_passer_storage_root: B256::from_slice(next()?),
        transactions_root: B256::from_slice(next()?),
        transaction_count: U256::from_be_slice(next()?),
        withdrawals_root: B256::from_slice(next()?),
        withdrawal_count: U256::from_be_slice(next()?),
        forced_queue_start: U256::from_be_slice(next()?),
        forced_transactions_consumed: U256::from_be_slice(next()?),
        forced_transactions_root: B256::from_slice(next()?),
        forced_transaction_count: U256::from_be_slice(next()?),
        execution_trace_root: B256::from_slice(next()?),
        trace_length: U256::from_be_slice(next()?),
        config_version: U256::from_be_slice(next()?),
        config_hash: B256::from_slice(next()?),
        codec_version: U256::from_be_slice(next()?),
        compression_version: U256::from_be_slice(next()?),
        da_mode: U256::from_be_slice(next()?),
        da_commitment: B256::from_slice(next()?),
        compressed_data_hash: B256::from_slice(next()?),
        uncompressed_data_hash: B256::from_slice(next()?),
        compressed_byte_size: U256::from_be_slice(next()?),
        uncompressed_byte_size: U256::from_be_slice(next()?),
        da_blob_count: U256::from_be_slice(next()?),
    };
    if words.next().is_some() {
        return Err(CommitmentError::InvalidBatchCalldata);
    }
    header.validate_shape()?;
    if header.submit_blob_calldata()?.as_slice() != calldata {
        return Err(CommitmentError::InvalidBatchCalldata);
    }
    Ok(header)
}

fn encode_batch_header_words(header: &BatchHeaderV5, encoder: &mut StaticAbi) {
    encoder.u256(header.l2_chain_id);
    encoder.u256(header.l1_chain_id);
    encoder.address(header.settlement_contract);
    encoder.u256(header.batch_number);
    encoder.u256(header.l2_start_block);
    encoder.u256(header.l2_end_block);
    encoder.u256(header.l1_origin_number);
    encoder.b256(header.l1_origin_hash);
    encoder.b256(header.parent_batch_hash);
    encoder.b256(header.pre_state_root);
    encoder.b256(header.post_state_root);
    encoder.b256(header.l2_end_block_hash);
    encoder.b256(header.l2_message_passer_storage_root);
    encoder.b256(header.transactions_root);
    encoder.u256(header.transaction_count);
    encoder.b256(header.withdrawals_root);
    encoder.u256(header.withdrawal_count);
    encoder.u256(header.forced_queue_start);
    encoder.u256(header.forced_transactions_consumed);
    encoder.b256(header.forced_transactions_root);
    encoder.u256(header.forced_transaction_count);
    encoder.b256(header.execution_trace_root);
    encoder.u256(header.trace_length);
    encoder.u256(header.config_version);
    encoder.b256(header.config_hash);
    encoder.u256(header.codec_version);
    encoder.u256(header.compression_version);
    encoder.u256(header.da_mode);
    encoder.b256(header.da_commitment);
    encoder.b256(header.compressed_data_hash);
    encoder.b256(header.uncompressed_data_hash);
    encoder.u256(header.compressed_byte_size);
    encoder.u256(header.uncompressed_byte_size);
    encoder.u256(header.da_blob_count);
}

fn decode_address_word(word: &[u8]) -> Result<Address, CommitmentError> {
    if word.len() != 32 || word[..12] != [0u8; 12] {
        return Err(CommitmentError::InvalidBatchCalldata);
    }
    Ok(Address::from_slice(&word[12..]))
}

struct StaticAbi {
    bytes: Vec<u8>,
}

impl StaticAbi {
    fn with_words(words: usize) -> Self {
        Self {
            bytes: Vec::with_capacity(words * 32),
        }
    }

    fn b256(&mut self, value: B256) {
        self.bytes.extend_from_slice(value.as_slice());
    }

    fn u256(&mut self, value: U256) {
        self.bytes.extend_from_slice(&value.to_be_bytes::<32>());
    }

    fn address(&mut self, value: Address) {
        self.bytes.extend_from_slice(&[0u8; 12]);
        self.bytes.extend_from_slice(value.as_slice());
    }

    fn bool(&mut self, value: bool) {
        self.u256(U256::from(value as u8));
    }

    fn hash(self) -> B256 {
        keccak256(&self.bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::{address, b256};

    fn withdrawal() -> WithdrawalMessageV3 {
        WithdrawalMessageV3 {
            source_chain_id: U256::from(420_377),
            destination_chain_id: U256::from(1),
            l2_message_passer: address!("4200000000000000000000000000000000000016"),
            l2_sender: address!("4200000000000000000000000000000000000010"),
            l1_bridge: address!("0000000000000000000000000000000000b41d6e"),
            nonce: U256::from(1234),
            token: Address::ZERO,
            from: address!("00000000000000000000000000000000000a11ce"),
            to: address!("0000000000000000000000000000000000000b0b"),
            amount: U256::from(1_000_000_000_000_000_000u64),
        }
    }

    fn forced_call(index: u64, data: &[u8]) -> ForcedCallV2 {
        ForcedCallV2 {
            l1_chain_id: U256::from(11_155_111),
            l2_chain_id: U256::from(420_377),
            settlement_contract: address!("0000000000000000000000000000000000b41d6e"),
            queue_index: U256::from(index),
            enqueuer: address!("00000000000000000000000000000000000a11ce"),
            target: address!("4200000000000000000000000000000000000010"),
            gas_limit: 250_000,
            data_hash: keccak256(data),
        }
    }

    #[test]
    fn transaction_root_matches_solidity() {
        let transactions = vec![
            hex::decode("02f86c0102030405060708090a0b0c0d0e0f").unwrap(),
            hex::decode("01f8611112131415161718191a1b1c1d1e1f").unwrap(),
            hex::decode("f85f202122232425262728292a2b2c2d2e2f").unwrap(),
        ];
        assert_eq!(
            transactions_root_v1(U256::from(420_377), U256::from(7), &transactions).unwrap(),
            b256!("005145bc9a4a279514567300dc3e452f2952785a8dd8b7e72796ad4b77ee41ad")
        );
    }

    #[test]
    fn withdrawal_vectors_match_solidity() {
        let message = withdrawal();
        assert_eq!(
            message.hash(),
            b256!("8a69ce28450c8409c7ef67d01b484b36fbf5e45682337da8c5961e032698cbf4")
        );
        assert_eq!(
            message.leaf(U256::from(7), U256::from(3)).unwrap(),
            b256!("40ec2211608f036ef11da8cb7a71d9c097ff3a2f09ef6b123fa1f0798ce1aff4")
        );
    }

    #[test]
    fn deposit_vector_matches_solidity() {
        let message = DepositMessageV1 {
            source_chain_id: U256::from(11_155_111),
            destination_chain_id: U256::from(420_377),
            l1_bridge: address!("0000000000000000000000000000000000b41d6e"),
            l2_bridge: address!("4200000000000000000000000000000000000010"),
            nonce: U256::from(9),
            l1_token: address!("111122223333444455556666777788889999aaaa"),
            l2_token: address!("22223333444455556666777788889999aaaabbbb"),
            from: address!("00000000000000000000000000000000000a11ce"),
            to: address!("0000000000000000000000000000000000000b0b"),
            amount: U256::from(25_000_000),
        };
        assert_eq!(
            message.hash(),
            b256!("8996a42cca16ac3934a6f78266885f4dedd16f4d681292c321890c63d3fe5fe8")
        );
    }

    #[test]
    fn source_commitments_match_solidity() {
        let deposit = DepositSourceV1 {
            l1_chain_id: U256::from(11_155_111),
            l1_bridge: address!("0000000000000000000000000000000000b41d6e"),
            l1_block_hash: b256!(
                "962d25df8b6a1be6253a5ef18402bd25c45d71fd2dfa155d1be8b9d33902e98c"
            ),
            l1_transaction_hash: b256!(
                "fedf987a5028939b1a2a6a5ffe7c0281bf72317e77d6c2e4205b5feea8440904"
            ),
            l1_log_index: U256::from(2),
            deposit_id: b256!("8996a42cca16ac3934a6f78266885f4dedd16f4d681292c321890c63d3fe5fe8"),
        };
        assert_eq!(
            deposit.hash().unwrap(),
            b256!("43435dfd99e6c5b4b818633f4dc2370f785d79d11df8818912e5e69808ea8f43")
        );

        let forced = ForcedSourceV1 {
            l1_chain_id: U256::from(11_155_111),
            settlement_contract: address!("0000000000000000000000000000000000b41d6e"),
            l1_block_hash: b256!(
                "1d6f7daecc5efc29fdb6b9515ffba258bdaaf6139b026f8861548227765dbd29"
            ),
            l1_transaction_hash: b256!(
                "f15213739a09ff8a21871daa314990712d760196eb16a3fc1f437115320b73c3"
            ),
            l1_log_index: U256::from(4),
            queue_index: U256::from(5),
            call_hash: b256!("b0dc6d064ea6caebf700827e10e7c77541b42c8bc346f0aa527faa96ba838a23"),
        };
        assert_eq!(
            forced.hash().unwrap(),
            b256!("797f66ef89923d21230185b0c42684ef99550577193e727fd07532ee72edf1d4")
        );
    }

    fn forced_origin_transaction() -> L1OriginTransactionV1 {
        L1OriginTransactionV1 {
            source_hash: b256!("797f66ef89923d21230185b0c42684ef99550577193e727fd07532ee72edf1d4"),
            from: address!("00000000000000000000000000000000000a11ce"),
            to: address!("4200000000000000000000000000000000000010"),
            mint: U256::ZERO,
            value: U256::ZERO,
            gas_limit: 250_000,
            data: hex::decode("deadbeef").unwrap(),
        }
    }

    #[test]
    fn l1_origin_transaction_matches_op_envelope_vector() {
        let transaction = forced_origin_transaction();
        let encoded = transaction.encode().unwrap();
        assert_eq!(
            hex::encode(&encoded),
            "7ef857a0797f66ef89923d21230185b0c42684ef99550577193e727fd07532ee72edf1d49400000000000000000000000000000000000a11ce94420000000000000000000000000000000000001080808303d0908084deadbeef"
        );
        assert_eq!(
            transaction.hash().unwrap(),
            b256!("c0123db6366e0f7de791b36ee3a47db549e909292ac7a9e7835b2c11cebc87be")
        );
        assert_eq!(
            L1OriginTransactionV1::decode(&encoded).unwrap(),
            transaction
        );
    }

    #[test]
    fn l1_origin_decoder_rejects_non_canonical_and_malformed_encodings() {
        let encoded = forced_origin_transaction().encode().unwrap();
        let mut wrong_type = encoded.clone();
        wrong_type[0] = 0x7f;
        assert_eq!(
            L1OriginTransactionV1::decode(&wrong_type),
            Err(CommitmentError::InvalidL1OriginEncoding)
        );
        let mut trailing = encoded.clone();
        trailing.push(0);
        assert_eq!(
            L1OriginTransactionV1::decode(&trailing),
            Err(CommitmentError::InvalidL1OriginEncoding)
        );
        assert_eq!(
            L1OriginTransactionV1::decode(&encoded[..encoded.len() - 1]),
            Err(CommitmentError::InvalidL1OriginEncoding)
        );
        let mut non_canonical_false = encoded.clone();
        let false_position = non_canonical_false.len() - 6;
        assert_eq!(non_canonical_false[false_position], 0x80);
        non_canonical_false[false_position] = 0x00;
        assert!(L1OriginTransactionV1::decode(&non_canonical_false).is_err());
    }

    #[test]
    fn forced_result_and_token_pair_match_solidity() {
        let transaction = forced_origin_transaction();
        let result = ForcedResultV1 {
            l2_chain_id: U256::from(420_377),
            batch_number: U256::from(7),
            queue_index: U256::from(5),
            source_hash: transaction.source_hash,
            transaction_index: U256::from(1),
            transaction_hash: transaction.hash().unwrap(),
            success: false,
            gas_used: U256::from(53_210),
            return_data_hash: b256!(
                "76d70150d4e82656df2934c22ced0d72e2b97096069156da3041db95725a58a7"
            ),
        };
        assert_eq!(
            result.hash().unwrap(),
            b256!("a52f2743c59b12e9188af12a921d28b19837773b6a819df3a068f22cc962833b")
        );

        let salt = token_pair_salt_v2(
            U256::from(11_155_111),
            U256::from(420_377),
            address!("111122223333444455556666777788889999aaaa"),
        )
        .unwrap();
        assert_eq!(
            salt,
            b256!("e7690992edea1719961c638bf48251342459c22f24097827ce8df69eb65fef68")
        );
        assert_eq!(
            create2_address(
                address!("4200000000000000000000000000000000000012"),
                salt,
                b256!("e29a70755a0dc149d669852c988bd7795b5c9545516950a1acbe9d17c3d422cf")
            )
            .unwrap(),
            address!("622b20828a59f5efc74db2c7404febd2afaa18ff")
        );
    }

    #[test]
    fn multi_withdrawal_root_matches_solidity() {
        let mut messages = Vec::new();
        for i in 0..3u64 {
            let mut message = withdrawal();
            message.nonce += U256::from(i);
            message.amount += U256::from(i * 1_000);
            messages.push(message);
        }
        assert_eq!(
            withdrawals_root_v1(U256::from(7), &messages).unwrap(),
            b256!("fc4a10a9b48c7cab06580ba597260621f8de6bf6e99590903269a3d70bad7e32")
        );
    }

    #[test]
    fn forced_range_matches_solidity() {
        let calls = vec![
            forced_call(5, &hex::decode("deadbeef").unwrap()),
            forced_call(6, &[1, 2, 3]),
        ];
        assert_eq!(
            calls[0].hash(),
            b256!("b0dc6d064ea6caebf700827e10e7c77541b42c8bc346f0aa527faa96ba838a23")
        );
        assert_eq!(
            calls[1].hash(),
            b256!("bab1d74bb575b2c480f8e78e87e7f7d2ebe49544356dec29281a25cb38d9858b")
        );
        assert_eq!(
            forced_range_root_v1(&calls).unwrap(),
            b256!("e2f92b5d113094aca9f71e75ccfc1d0bd1cda37353bf5905929a654f4a4ea746")
        );
    }

    #[test]
    fn blob_set_matches_solidity() {
        let hashes = [
            b256!("01000000000000000000000000000000000000000000000000000000000a11ce"),
            b256!("0100000000000000000000000000000000000000000000000000000000000b0b"),
        ];
        assert_eq!(
            blob_set_commitment_v1(&hashes).unwrap(),
            b256!("d1212627bc25ab991fcc3f451d92f46fe722c8906c35ad9eca96f6d7f8b74b4b")
        );
    }

    #[test]
    fn batch_header_v5_matches_solidity() {
        assert_eq!(
            batch_header_domain_v5(),
            b256!("2818a98c56a4b0363fe63f146330d89cf2cd8fd57847165803a7a336a6003df5")
        );
        assert_eq!(
            batch_genesis_parent_v5(),
            b256!("3ec5525335cc7610dabd12d5c57436c11ff3247073c7fd7843b94fc63582b274")
        );
        let header = BatchHeaderV5 {
            l2_chain_id: U256::from(420_377),
            l1_chain_id: U256::from(1),
            settlement_contract: address!("0000000000000000000000000000000000b41d6e"),
            batch_number: U256::from(2),
            l2_start_block: U256::from(101),
            l2_end_block: U256::from(200),
            l1_origin_number: U256::from(22_000_000),
            l1_origin_hash: keccak256(b"l1-origin"),
            parent_batch_hash: keccak256(b"parent"),
            pre_state_root: keccak256(b"pre"),
            post_state_root: keccak256(b"post"),
            l2_end_block_hash: keccak256(b"terminal-block"),
            l2_message_passer_storage_root: keccak256(b"message-passer-storage"),
            transactions_root: keccak256(b"transactions"),
            transaction_count: U256::from(12),
            withdrawals_root: keccak256(b"withdrawals"),
            withdrawal_count: U256::from(4),
            forced_queue_start: U256::from(5),
            forced_transactions_consumed: U256::from(7),
            forced_transactions_root: b256!(
                "e2f92b5d113094aca9f71e75ccfc1d0bd1cda37353bf5905929a654f4a4ea746"
            ),
            forced_transaction_count: U256::from(2),
            execution_trace_root: keccak256(b"trace"),
            trace_length: U256::from(50_000),
            config_version: U256::from(7),
            config_hash: keccak256(b"config-v7"),
            codec_version: U256::from(3),
            compression_version: U256::from(1),
            da_mode: U256::from(2),
            da_commitment: b256!(
                "d1212627bc25ab991fcc3f451d92f46fe722c8906c35ad9eca96f6d7f8b74b4b"
            ),
            compressed_data_hash: keccak256(b"compressed"),
            uncompressed_data_hash: keccak256(b"uncompressed"),
            compressed_byte_size: U256::from(100_000),
            uncompressed_byte_size: U256::from(1_000_000),
            da_blob_count: U256::from(2),
        };
        header.validate_shape().unwrap();
        assert_eq!(
            header.hash(),
            b256!("884bbb275af278f1962a4707e317aed51f06db8346ce7ddc8f8ee88a4d4276f1")
        );
        assert_eq!(
            output_root_v0(
                header.post_state_root,
                header.l2_message_passer_storage_root,
                header.l2_end_block_hash,
            )
            .unwrap(),
            b256!("d6f96f13ad5817b2aee12fd64dc12eb46ada68f7000263bd4f1be83c1bc17d9a")
        );
        assert_eq!(
            header.output_root().unwrap(),
            b256!("d6f96f13ad5817b2aee12fd64dc12eb46ada68f7000263bd4f1be83c1bc17d9a")
        );
        let calldata = header.submit_blob_calldata().unwrap();
        assert_eq!(calldata.len(), 4 + 32 * 34);
        // Independently pinned to Solidity's SequencerFacet.submitBatchBlob selector.
        assert_eq!(&calldata[..4], &[0x77, 0x5c, 0x17, 0xfe]);
        assert_eq!(
            decode_submit_batch_blob_calldata_v5(&calldata).unwrap(),
            header
        );
        let mut tampered = calldata;
        tampered[0] ^= 1;
        assert_eq!(
            decode_submit_batch_blob_calldata_v5(&tampered),
            Err(CommitmentError::InvalidBatchCalldata)
        );
        let mut legacy_v4_selector = header.submit_blob_calldata().unwrap();
        legacy_v4_selector[..4].copy_from_slice(&[0xfd, 0x12, 0xac, 0x38]);
        assert_eq!(
            decode_submit_batch_blob_calldata_v5(&legacy_v4_selector),
            Err(CommitmentError::InvalidBatchCalldata)
        );

        let mut missing_trace = header.clone();
        missing_trace.execution_trace_root = B256::ZERO;
        assert_eq!(
            missing_trace.validate_shape(),
            Err(CommitmentError::InvalidExecutionTrace)
        );
        let mut missing_terminal_block = header.clone();
        missing_terminal_block.l2_end_block_hash = B256::ZERO;
        assert_eq!(
            missing_terminal_block.validate_shape(),
            Err(CommitmentError::MissingBatchCommitment)
        );
        let mut missing_message_passer = header.clone();
        missing_message_passer.l2_message_passer_storage_root = B256::ZERO;
        assert_eq!(
            missing_message_passer.validate_shape(),
            Err(CommitmentError::MissingBatchCommitment)
        );
        let mut oversized = header.clone();
        oversized.uncompressed_byte_size = U256::from(MAX_UNCOMPRESSED_BATCH_BYTES_V1 + 1);
        assert_eq!(
            oversized.validate_shape(),
            Err(CommitmentError::DaSizeLimit)
        );
        let mut none_with_da = header;
        none_with_da.da_mode = U256::ZERO;
        assert_eq!(
            none_with_da.validate_shape(),
            Err(CommitmentError::InvalidDaShape)
        );
    }

    #[test]
    fn malformed_forced_range_fails_closed() {
        let calls = vec![forced_call(5, b"a"), forced_call(7, b"b")];
        assert_eq!(
            forced_range_root_v1(&calls),
            Err(CommitmentError::InvalidForcedQueueRange)
        );
    }
}
