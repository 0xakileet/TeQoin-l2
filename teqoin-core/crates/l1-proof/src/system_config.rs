use alloy_primitives::{Address, B256, U256};
use teqoin_merkle::keccak256;

use crate::{
    verify_eip1186_account, Eip1186AccountProof, L1ProofError, VerifiedEip1186Account,
    VerifiedExecutionHeader,
};

pub const CONFIG_ACTIVATIONS_SLOT: u64 = 12;
pub const CONFIG_SNAPSHOTS_SLOT: u64 = 13;
pub const MAX_CONFIG_ACTIVATIONS: usize = 65_536;

const MIN_CHALLENGE_PERIOD: u64 = 86_400;
const MAX_CHALLENGE_PERIOD: u64 = 30 * 86_400;
const MIN_FORCED_INCLUSION_WINDOW: u64 = 3_600;
const MAX_FORCED_INCLUSION_WINDOW: u64 = 7 * 86_400;
const MIN_FORCED_INCLUSION_FEE: u64 = 1_000_000_000;
const MAX_FORCED_INCLUSION_FEE: u64 = 1_000_000_000_000_000_000;
const MIN_PROPOSER_BOND: u64 = 1_000_000_000_000_000_000;
const MAX_FEE_SCALAR: u32 = 10_000_000;
const MIN_BLOCKS_PER_BATCH: u64 = 1;
const MAX_BLOCKS_PER_BATCH: u64 = 10_000;
const MIN_ORIGIN_TRANSACTIONS_PER_BLOCK: u32 = 2;
const MAX_ORIGIN_TRANSACTIONS_PER_BLOCK: u32 = 256;
const MIN_FORCED_CALL_GAS: u64 = 21_000;
const MAX_FORCED_CALL_GAS: u64 = 5_000_000;
const MAX_ORIGIN_GAS_PER_BLOCK: u64 = 100_000_000;
const MAX_L2_BLOCK_GAS_LIMIT: u64 = 100_000_000;
const MIN_L2_BLOCK_TIME_SECONDS: u32 = 1;
const MAX_L2_BLOCK_TIME_SECONDS: u32 = 30;
const MAX_SEQUENCER_DRIFT_SECONDS: u64 = 3_600;
const MIN_L1_ORIGIN_LAG_BLOCKS: u16 = 128;
const MAX_L1_ORIGIN_LAG_BLOCKS: u16 = 255;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SystemConfigV4Context {
    pub l1_chain_id: U256,
    pub l2_chain_id: U256,
    pub system_config: Address,
    pub settlement_contract: Address,
    pub batch_number: U256,
    pub expected_config_version: U256,
    pub expected_config_hash: B256,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SystemConfigV4Snapshot {
    pub challenge_period: u64,
    pub forced_inclusion_window: u64,
    pub l1_base_fee_scalar: u32,
    pub blob_base_fee_scalar: u32,
    pub batch_codec_version: u32,
    pub batch_compression_version: u32,
    pub origin_max_transactions_per_block: u32,
    pub origin_max_gas_per_block: u64,
    pub max_forced_call_gas: u64,
    pub l2_block_gas_limit: u64,
    pub l2_block_time_seconds: u32,
    pub max_sequencer_drift_seconds: u64,
    pub max_l1_origin_lag_blocks: u16,
    pub forced_inclusion_fee: U256,
    pub proposer_bond: U256,
    pub blocks_per_batch: U256,
    pub guardian: Address,
    pub da_policy_count: U256,
    pub da_policy_history_hash: B256,
    pub activation_batch: U256,
    pub config_hash: B256,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthenticatedSystemConfigV4 {
    pub l1_block_number: u64,
    pub l1_block_hash: B256,
    pub l1_block_timestamp: u64,
    pub batch_number: U256,
    pub config_version: U256,
    pub snapshot: SystemConfigV4Snapshot,
}

/// Authenticate the complete activation history and the batch-selected V4
/// snapshot against one hash-verified L1 execution header.
pub fn verify_system_config_v4_snapshot(
    header: &VerifiedExecutionHeader,
    proof: &Eip1186AccountProof,
    context: &SystemConfigV4Context,
) -> Result<AuthenticatedSystemConfigV4, L1ProofError> {
    if context.l1_chain_id.is_zero() || context.l2_chain_id.is_zero() {
        return Err(L1ProofError::InvalidSystemConfig("zero chain id"));
    }
    if context.system_config.is_zero() || context.settlement_contract.is_zero() {
        return Err(L1ProofError::InvalidSystemConfig("zero protocol address"));
    }
    if context.batch_number.is_zero() || context.expected_config_version.is_zero() {
        return Err(L1ProofError::InvalidSystemConfig(
            "zero batch or configuration version",
        ));
    }
    if context.expected_config_hash.is_zero() {
        return Err(L1ProofError::InvalidSystemConfig("zero configuration hash"));
    }
    if proof.address != context.system_config {
        return Err(L1ProofError::InvalidSystemConfig(
            "proof account is not the pinned SystemConfig",
        ));
    }

    let account = verify_eip1186_account(header, proof)?;
    let activation_count_word = required_storage(&account, U256::from(CONFIG_ACTIVATIONS_SLOT))?;
    if activation_count_word.is_zero() || activation_count_word > U256::from(MAX_CONFIG_ACTIVATIONS)
    {
        return Err(L1ProofError::InvalidSystemConfig(
            "configuration activation count outside parser safety bounds",
        ));
    }
    let activation_count = activation_count_word.to::<usize>();

    let activation_base = storage_array_base(CONFIG_ACTIVATIONS_SLOT);
    let mut resolved_version = U256::ZERO;
    let mut resolved_activation = U256::ZERO;
    let mut previous_activation = U256::ZERO;
    for index in 0..activation_count {
        let activation_slot = activation_base.wrapping_add(U256::from(index * 2));
        let version_slot = activation_slot.wrapping_add(U256::from(1));
        let activation = required_storage(&account, activation_slot)?;
        let version = required_storage(&account, version_slot)?;
        if activation.is_zero() || activation <= previous_activation {
            return Err(L1ProofError::InvalidSystemConfig(
                "configuration activations are not strictly increasing",
            ));
        }
        if version != U256::from(index + 1) {
            return Err(L1ProofError::InvalidSystemConfig(
                "configuration versions are not contiguous",
            ));
        }
        if activation <= context.batch_number {
            resolved_version = version;
            resolved_activation = activation;
        }
        previous_activation = activation;
    }
    if resolved_version.is_zero() {
        return Err(L1ProofError::InvalidSystemConfig(
            "no configuration is active for the batch",
        ));
    }
    if resolved_version != context.expected_config_version {
        return Err(L1ProofError::InvalidSystemConfig(
            "batch resolves to a different configuration version",
        ));
    }

    let snapshot = decode_snapshot(&account, resolved_version)?;
    if snapshot.activation_batch != resolved_activation {
        return Err(L1ProofError::InvalidSystemConfig(
            "snapshot activation does not match activation history",
        ));
    }
    validate_snapshot(&snapshot)?;

    let computed_hash = compute_system_config_v4_hash(context, &snapshot);
    if snapshot.config_hash != computed_hash || context.expected_config_hash != computed_hash {
        return Err(L1ProofError::SystemConfigHashMismatch);
    }

    let required_proofs =
        1usize
            .checked_add(activation_count.checked_mul(2).ok_or(
                L1ProofError::InvalidSystemConfig("configuration proof count overflow"),
            )?)
            .and_then(|count| count.checked_add(11))
            .ok_or(L1ProofError::InvalidSystemConfig(
                "configuration proof count overflow",
            ))?;
    if account.proven_storage_len() != required_proofs {
        return Err(L1ProofError::InvalidSystemConfig(
            "unexpected or missing SystemConfig storage proof",
        ));
    }

    Ok(AuthenticatedSystemConfigV4 {
        l1_block_number: header.number(),
        l1_block_hash: header.hash(),
        l1_block_timestamp: header.timestamp(),
        batch_number: context.batch_number,
        config_version: resolved_version,
        snapshot,
    })
}

/// Reproduce Solidity's `abi.encode` V4 snapshot hash byte-for-byte.
pub fn compute_system_config_v4_hash(
    context: &SystemConfigV4Context,
    snapshot: &SystemConfigV4Snapshot,
) -> B256 {
    let domain = keccak256(b"TEQOIN_SYSTEM_CONFIG_V4");
    let mut encoded = Vec::with_capacity(26 * 32);
    push_b256(&mut encoded, domain);
    push_u256(&mut encoded, context.l1_chain_id);
    push_address(&mut encoded, context.system_config);
    push_address(&mut encoded, context.settlement_contract);
    push_u256(&mut encoded, context.l2_chain_id);
    push_u256(&mut encoded, context.expected_config_version);
    push_u256(&mut encoded, snapshot.activation_batch);
    push_u64(&mut encoded, snapshot.challenge_period);
    push_u64(&mut encoded, snapshot.forced_inclusion_window);
    push_u256(&mut encoded, snapshot.forced_inclusion_fee);
    push_u256(&mut encoded, snapshot.proposer_bond);
    push_u256(&mut encoded, snapshot.blocks_per_batch);
    push_u32(&mut encoded, snapshot.l1_base_fee_scalar);
    push_u32(&mut encoded, snapshot.blob_base_fee_scalar);
    push_u32(&mut encoded, snapshot.batch_codec_version);
    push_u32(&mut encoded, snapshot.batch_compression_version);
    push_u32(&mut encoded, snapshot.origin_max_transactions_per_block);
    push_u64(&mut encoded, snapshot.origin_max_gas_per_block);
    push_u64(&mut encoded, snapshot.max_forced_call_gas);
    push_u64(&mut encoded, snapshot.l2_block_gas_limit);
    push_u32(&mut encoded, snapshot.l2_block_time_seconds);
    push_u64(&mut encoded, snapshot.max_sequencer_drift_seconds);
    push_u16(&mut encoded, snapshot.max_l1_origin_lag_blocks);
    push_address(&mut encoded, snapshot.guardian);
    push_u256(&mut encoded, snapshot.da_policy_count);
    push_b256(&mut encoded, snapshot.da_policy_history_hash);
    debug_assert_eq!(encoded.len(), 26 * 32);
    keccak256(&encoded)
}

fn decode_snapshot(
    account: &VerifiedEip1186Account,
    version: U256,
) -> Result<SystemConfigV4Snapshot, L1ProofError> {
    let base = storage_mapping_base(version, CONFIG_SNAPSHOTS_SLOT);
    let mut slots = [U256::ZERO; 11];
    for (index, value) in slots.iter_mut().enumerate() {
        *value = required_storage(account, base.wrapping_add(U256::from(index)))?;
    }

    Ok(SystemConfigV4Snapshot {
        challenge_period: packed_u64(slots[0], 0),
        forced_inclusion_window: packed_u64(slots[0], 8),
        l1_base_fee_scalar: packed_u32(slots[0], 16),
        blob_base_fee_scalar: packed_u32(slots[0], 20),
        batch_codec_version: packed_u32(slots[0], 24),
        batch_compression_version: packed_u32(slots[0], 28),
        origin_max_transactions_per_block: packed_u32(slots[1], 0),
        origin_max_gas_per_block: packed_u64(slots[1], 4),
        max_forced_call_gas: packed_u64(slots[1], 12),
        l2_block_gas_limit: packed_u64(slots[1], 20),
        l2_block_time_seconds: packed_u32(slots[1], 28),
        max_sequencer_drift_seconds: packed_u64(slots[2], 0),
        max_l1_origin_lag_blocks: packed_u16(slots[2], 8),
        forced_inclusion_fee: slots[3],
        proposer_bond: slots[4],
        blocks_per_batch: slots[5],
        guardian: address_from_word(slots[6]),
        da_policy_count: slots[7],
        da_policy_history_hash: B256::from(slots[8].to_be_bytes::<32>()),
        activation_batch: slots[9],
        config_hash: B256::from(slots[10].to_be_bytes::<32>()),
    })
}

fn validate_snapshot(snapshot: &SystemConfigV4Snapshot) -> Result<(), L1ProofError> {
    if !(MIN_CHALLENGE_PERIOD..=MAX_CHALLENGE_PERIOD).contains(&snapshot.challenge_period) {
        return invalid("challenge period outside protocol bounds");
    }
    if !(MIN_FORCED_INCLUSION_WINDOW..=MAX_FORCED_INCLUSION_WINDOW)
        .contains(&snapshot.forced_inclusion_window)
    {
        return invalid("forced-inclusion window outside protocol bounds");
    }
    if snapshot.forced_inclusion_fee < U256::from(MIN_FORCED_INCLUSION_FEE)
        || snapshot.forced_inclusion_fee > U256::from(MAX_FORCED_INCLUSION_FEE)
    {
        return invalid("forced-inclusion fee outside protocol bounds");
    }
    if snapshot.proposer_bond < U256::from(MIN_PROPOSER_BOND)
        || snapshot.proposer_bond > U256::from(1_000_000_000_000_000_000_000u128)
    {
        return invalid("proposer bond outside protocol bounds");
    }
    if snapshot.l1_base_fee_scalar > MAX_FEE_SCALAR
        || snapshot.blob_base_fee_scalar > MAX_FEE_SCALAR
    {
        return invalid("fee scalar outside protocol bounds");
    }
    if snapshot.batch_codec_version == 0 || snapshot.batch_compression_version == 0 {
        return invalid("zero batch encoding version");
    }
    if snapshot.blocks_per_batch < U256::from(MIN_BLOCKS_PER_BATCH)
        || snapshot.blocks_per_batch > U256::from(MAX_BLOCKS_PER_BATCH)
    {
        return invalid("blocks-per-batch outside protocol bounds");
    }
    if !(MIN_ORIGIN_TRANSACTIONS_PER_BLOCK..=MAX_ORIGIN_TRANSACTIONS_PER_BLOCK)
        .contains(&snapshot.origin_max_transactions_per_block)
    {
        return invalid("origin transaction count outside protocol bounds");
    }
    if !(MIN_FORCED_CALL_GAS..=MAX_FORCED_CALL_GAS).contains(&snapshot.max_forced_call_gas) {
        return invalid("forced-call gas outside protocol bounds");
    }
    if snapshot.origin_max_gas_per_block > MAX_ORIGIN_GAS_PER_BLOCK
        || snapshot.origin_max_gas_per_block < snapshot.max_forced_call_gas.saturating_mul(2)
    {
        return invalid("origin gas budget violates joint forced-call bound");
    }
    if snapshot.l2_block_gas_limit > MAX_L2_BLOCK_GAS_LIMIT
        || snapshot.origin_max_gas_per_block > snapshot.l2_block_gas_limit
    {
        return invalid("origin gas budget exceeds block gas limit");
    }
    if !(MIN_L2_BLOCK_TIME_SECONDS..=MAX_L2_BLOCK_TIME_SECONDS)
        .contains(&snapshot.l2_block_time_seconds)
    {
        return invalid("L2 block time outside protocol bounds");
    }
    if snapshot.max_sequencer_drift_seconds == 0
        || snapshot.max_sequencer_drift_seconds > MAX_SEQUENCER_DRIFT_SECONDS
    {
        return invalid("sequencer drift outside protocol bounds");
    }
    let blocks_per_batch = snapshot.blocks_per_batch.to::<u64>();
    let cadence = u64::from(snapshot.l2_block_time_seconds)
        .checked_mul(blocks_per_batch)
        .ok_or(L1ProofError::InvalidSystemConfig("batch cadence overflow"))?;
    if cadence > snapshot.max_sequencer_drift_seconds {
        return invalid("batch cadence exceeds sequencer drift");
    }
    if !(MIN_L1_ORIGIN_LAG_BLOCKS..=MAX_L1_ORIGIN_LAG_BLOCKS)
        .contains(&snapshot.max_l1_origin_lag_blocks)
    {
        return invalid("L1-origin lag outside protocol bounds");
    }
    if snapshot.guardian.is_zero()
        || snapshot.da_policy_count.is_zero()
        || snapshot.da_policy_history_hash.is_zero()
        || snapshot.activation_batch.is_zero()
        || snapshot.config_hash.is_zero()
    {
        return invalid("zero required snapshot field");
    }
    Ok(())
}

fn required_storage(account: &VerifiedEip1186Account, slot: U256) -> Result<U256, L1ProofError> {
    account
        .storage_value(slot)
        .ok_or(L1ProofError::InvalidSystemConfig(
            "required storage slot was not proven",
        ))
}

fn storage_array_base(slot: u64) -> U256 {
    let hash = keccak256(&U256::from(slot).to_be_bytes::<32>());
    U256::from_be_slice(hash.as_slice())
}

fn storage_mapping_base(key: U256, slot: u64) -> U256 {
    let mut encoded = [0u8; 64];
    encoded[..32].copy_from_slice(&key.to_be_bytes::<32>());
    encoded[32..].copy_from_slice(&U256::from(slot).to_be_bytes::<32>());
    let hash = keccak256(&encoded);
    U256::from_be_slice(hash.as_slice())
}

fn packed_u16(word: U256, byte_offset: usize) -> u16 {
    ((word >> (byte_offset * 8)) & U256::from(u16::MAX)).to::<u16>()
}

fn packed_u32(word: U256, byte_offset: usize) -> u32 {
    ((word >> (byte_offset * 8)) & U256::from(u32::MAX)).to::<u32>()
}

fn packed_u64(word: U256, byte_offset: usize) -> u64 {
    ((word >> (byte_offset * 8)) & U256::from(u64::MAX)).to::<u64>()
}

fn address_from_word(word: U256) -> Address {
    let bytes = word.to_be_bytes::<32>();
    Address::from_slice(&bytes[12..])
}

fn push_u16(out: &mut Vec<u8>, value: u16) {
    push_u256(out, U256::from(value));
}

fn push_u32(out: &mut Vec<u8>, value: u32) {
    push_u256(out, U256::from(value));
}

fn push_u64(out: &mut Vec<u8>, value: u64) {
    push_u256(out, U256::from(value));
}

fn push_u256(out: &mut Vec<u8>, value: U256) {
    out.extend_from_slice(&value.to_be_bytes::<32>());
}

fn push_address(out: &mut Vec<u8>, value: Address) {
    out.extend_from_slice(&[0u8; 12]);
    out.extend_from_slice(value.as_slice());
}

fn push_b256(out: &mut Vec<u8>, value: B256) {
    out.extend_from_slice(value.as_slice());
}

fn invalid<T>(reason: &'static str) -> Result<T, L1ProofError> {
    Err(L1ProofError::InvalidSystemConfig(reason))
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use alloy_rlp::Header;
    use alloy_trie::{proof::ProofRetainer, HashBuilder, Nibbles};

    use super::*;
    use crate::{
        encode_account_value, minimal_u256_bytes, rlp_string, verify_execution_header,
        Eip1186StorageProof,
    };

    #[test]
    fn system_config_v4_hash_matches_solidity_golden_vector() {
        let expected = b256("c72dec4fb184aa444ce9866b5389a0566a0e4b97d13045aaf44f722c8037efa5");
        let context = SystemConfigV4Context {
            l1_chain_id: U256::from(11_155_111),
            l2_chain_id: U256::from(420_377),
            system_config: Address::from([0x11; 20]),
            settlement_contract: Address::from([0x22; 20]),
            batch_number: U256::from(42),
            expected_config_version: U256::from(7),
            expected_config_hash: expected,
        };
        let snapshot = SystemConfigV4Snapshot {
            challenge_period: 604_800,
            forced_inclusion_window: 3_600,
            l1_base_fee_scalar: 1_000_000,
            blob_base_fee_scalar: 1_000_000,
            batch_codec_version: 3,
            batch_compression_version: 1,
            origin_max_transactions_per_block: 256,
            origin_max_gas_per_block: 10_000_000,
            max_forced_call_gas: 5_000_000,
            l2_block_gas_limit: 30_000_000,
            l2_block_time_seconds: 5,
            max_sequencer_drift_seconds: 1_800,
            max_l1_origin_lag_blocks: 192,
            forced_inclusion_fee: U256::from(1_000_000_000u64),
            proposer_bond: U256::from(32_000_000_000_000_000_000u128),
            blocks_per_batch: U256::from(100),
            guardian: Address::from([0x33; 20]),
            da_policy_count: U256::from(2),
            da_policy_history_hash: b256(
                "70a72f61aa2b8ab9c03a885595305b3a7ce9b61bcde9ee4fb14a12518983a036",
            ),
            activation_batch: U256::from(42),
            config_hash: expected,
        };
        assert_eq!(compute_system_config_v4_hash(&context, &snapshot), expected);
        assert!(validate_snapshot(&snapshot).is_ok());
    }

    #[test]
    fn authenticates_activation_boundary_and_snapshot_from_eip1186_proof() {
        let system_config = Address::from([0x11; 20]);
        let settlement_contract = Address::from([0x22; 20]);
        let guardian = Address::from([0x33; 20]);
        let mut context = SystemConfigV4Context {
            l1_chain_id: U256::from(11_155_111),
            l2_chain_id: U256::from(420_377),
            system_config,
            settlement_contract,
            batch_number: U256::from(9),
            expected_config_version: U256::from(1),
            expected_config_hash: B256::ZERO,
        };
        let mut snapshot = SystemConfigV4Snapshot {
            challenge_period: 604_800,
            forced_inclusion_window: 3_600,
            l1_base_fee_scalar: 1_000_000,
            blob_base_fee_scalar: 1_000_000,
            batch_codec_version: 3,
            batch_compression_version: 1,
            origin_max_transactions_per_block: 256,
            origin_max_gas_per_block: 10_000_000,
            max_forced_call_gas: 5_000_000,
            l2_block_gas_limit: 30_000_000,
            l2_block_time_seconds: 5,
            max_sequencer_drift_seconds: 1_800,
            max_l1_origin_lag_blocks: 192,
            forced_inclusion_fee: U256::from(1_000_000_000u64),
            proposer_bond: U256::from(32_000_000_000_000_000_000u128),
            blocks_per_batch: U256::from(100),
            guardian,
            da_policy_count: U256::from(2),
            da_policy_history_hash: B256::from([0x77; 32]),
            activation_batch: U256::from(1),
            config_hash: B256::ZERO,
        };
        let config_hash = compute_system_config_v4_hash(&context, &snapshot);
        context.expected_config_hash = config_hash;
        snapshot.config_hash = config_hash;

        let mut storage = vec![(U256::from(CONFIG_ACTIVATIONS_SLOT), U256::from(2))];
        let activations_base = storage_array_base(CONFIG_ACTIVATIONS_SLOT);
        storage.extend([
            (activations_base, U256::from(1)),
            (activations_base.wrapping_add(U256::from(1)), U256::from(1)),
            (activations_base.wrapping_add(U256::from(2)), U256::from(10)),
            (activations_base.wrapping_add(U256::from(3)), U256::from(2)),
        ]);
        let snapshot_base = storage_mapping_base(U256::from(1), CONFIG_SNAPSHOTS_SLOT);
        for (index, value) in encode_snapshot_slots(&snapshot).into_iter().enumerate() {
            storage.push((snapshot_base.wrapping_add(U256::from(index)), value));
        }

        let (storage_root, storage_proofs) = storage_trie_proofs(&storage);
        let code_hash = B256::from([0x55; 32]);
        let account_value = encode_account_value(1, U256::ZERO, storage_root, code_hash);
        let account_key = keccak256(system_config.as_slice());
        let (state_root, account_proof) = single_leaf(account_key.as_slice(), &account_value);
        let raw_header = execution_header(state_root);
        let header = verify_execution_header(&raw_header, keccak256(&raw_header)).unwrap();
        let proof = Eip1186AccountProof {
            address: system_config,
            nonce: 1,
            balance: U256::ZERO,
            storage_root,
            code_hash,
            account_proof,
            storage_proofs,
        };

        let authenticated = verify_system_config_v4_snapshot(&header, &proof, &context).unwrap();
        assert_eq!(authenticated.config_version, U256::from(1));
        assert_eq!(authenticated.snapshot, snapshot);

        let mut wrong_hash = context.clone();
        wrong_hash.expected_config_hash = B256::from([0x99; 32]);
        assert_eq!(
            verify_system_config_v4_snapshot(&header, &proof, &wrong_hash),
            Err(L1ProofError::SystemConfigHashMismatch)
        );

        let mut missing_slot = proof.clone();
        missing_slot.storage_proofs.pop();
        assert!(matches!(
            verify_system_config_v4_snapshot(&header, &missing_slot, &context),
            Err(L1ProofError::InvalidSystemConfig(
                "required storage slot was not proven"
            ))
        ));

        let mut crosses_boundary = context;
        crosses_boundary.batch_number = U256::from(10);
        crosses_boundary.expected_config_version = U256::from(2);
        assert!(matches!(
            verify_system_config_v4_snapshot(&header, &proof, &crosses_boundary),
            Err(L1ProofError::InvalidSystemConfig(
                "required storage slot was not proven"
            ))
        ));
    }

    fn encode_snapshot_slots(snapshot: &SystemConfigV4Snapshot) -> [U256; 11] {
        let slot0 = U256::from(snapshot.challenge_period)
            | (U256::from(snapshot.forced_inclusion_window) << 64)
            | (U256::from(snapshot.l1_base_fee_scalar) << 128)
            | (U256::from(snapshot.blob_base_fee_scalar) << 160)
            | (U256::from(snapshot.batch_codec_version) << 192)
            | (U256::from(snapshot.batch_compression_version) << 224);
        let slot1 = U256::from(snapshot.origin_max_transactions_per_block)
            | (U256::from(snapshot.origin_max_gas_per_block) << 32)
            | (U256::from(snapshot.max_forced_call_gas) << 96)
            | (U256::from(snapshot.l2_block_gas_limit) << 160)
            | (U256::from(snapshot.l2_block_time_seconds) << 224);
        let slot2 = U256::from(snapshot.max_sequencer_drift_seconds)
            | (U256::from(snapshot.max_l1_origin_lag_blocks) << 64);
        let guardian = U256::from_be_slice(snapshot.guardian.as_slice());
        [
            slot0,
            slot1,
            slot2,
            snapshot.forced_inclusion_fee,
            snapshot.proposer_bond,
            snapshot.blocks_per_batch,
            guardian,
            snapshot.da_policy_count,
            U256::from_be_slice(snapshot.da_policy_history_hash.as_slice()),
            snapshot.activation_batch,
            U256::from_be_slice(snapshot.config_hash.as_slice()),
        ]
    }

    fn storage_trie_proofs(storage: &[(U256, U256)]) -> (B256, Vec<Eip1186StorageProof>) {
        let mut entries: Vec<(Nibbles, U256, Vec<u8>)> = storage
            .iter()
            .map(|(slot, value)| {
                let key = keccak256(&slot.to_be_bytes::<32>());
                (
                    Nibbles::unpack(key),
                    *slot,
                    rlp_string(&minimal_u256_bytes(*value)),
                )
            })
            .collect();
        entries.sort_unstable_by_key(|entry| entry.0);
        let retainer = ProofRetainer::from_iter(entries.iter().map(|entry| entry.0));
        let mut builder = HashBuilder::default().with_proof_retainer(retainer);
        for (key, _, value) in &entries {
            builder.add_leaf(*key, value);
        }
        let root = B256::from_slice(builder.root().as_slice());
        let nodes = builder.take_proof_nodes();
        let values: HashMap<U256, U256> = storage.iter().copied().collect();
        let proofs = entries
            .into_iter()
            .map(|(key, slot, _)| Eip1186StorageProof {
                slot,
                value: values[&slot],
                proof: nodes
                    .matching_nodes_sorted(&key)
                    .into_iter()
                    .map(|(_, node)| node.to_vec())
                    .collect(),
            })
            .collect();
        (root, proofs)
    }

    fn single_leaf(key: &[u8], value: &[u8]) -> (B256, Vec<Vec<u8>>) {
        let nibbles = crate::bytes_to_nibbles(key);
        let node = crate::rlp_list_raw(&[
            rlp_string(&crate::compact_encode(&nibbles, true)),
            rlp_string(value),
        ]);
        (keccak256(&node), vec![node])
    }

    fn execution_header(state_root: B256) -> Vec<u8> {
        let rlp_bytes = |value: &[u8]| rlp_string(value);
        let mut fields = vec![rlp_bytes(B256::from([1u8; 32]).as_slice()); 20];
        fields[3] = rlp_bytes(state_root.as_slice());
        fields[4] = rlp_bytes(B256::from([2u8; 32]).as_slice());
        fields[5] = rlp_bytes(B256::from([3u8; 32]).as_slice());
        fields[8] = alloy_rlp::encode(1_000u64);
        fields[9] = alloy_rlp::encode(30_000_000u64);
        fields[11] = alloy_rlp::encode(1_700_000_000u64);
        let payload_length = fields.iter().map(Vec::len).sum();
        let mut out = Vec::new();
        Header {
            list: true,
            payload_length,
        }
        .encode(&mut out);
        for field in fields {
            out.extend_from_slice(&field);
        }
        out
    }

    fn b256(value: &str) -> B256 {
        let bytes: Vec<u8> = (0..value.len())
            .step_by(2)
            .map(|index| u8::from_str_radix(&value[index..index + 2], 16).unwrap())
            .collect();
        B256::from_slice(&bytes)
    }
}
