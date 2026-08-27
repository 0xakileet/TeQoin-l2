use alloy_primitives::{Address, B256, U256};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use thiserror::Error;

/// Logical L1 pipeline that owns an outbound transaction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum L1Flow {
    Batch,
    Queue,
    Finalizer,
}

/// Current lifecycle status for one L1 transaction attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum TxStatus {
    Created,
    Signed,
    Submitted,
    Pending,
    MinedSuccess,
    MinedReverted,
    Replaced,
    Dropped,
    Cancelled,
    Failed,
}

impl TxStatus {
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            TxStatus::MinedSuccess
                | TxStatus::MinedReverted
                | TxStatus::Replaced
                | TxStatus::Dropped
                | TxStatus::Cancelled
                | TxStatus::Failed
        )
    }

    pub fn blocks_nonce(self) -> bool {
        matches!(
            self,
            TxStatus::Signed | TxStatus::Submitted | TxStatus::Pending
        )
    }
}

/// One concrete signed/submitted transaction attempt for an operation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TxAttempt {
    pub flow: L1Flow,
    pub operation_id: String,
    pub signer: Address,
    pub nonce: u64,
    pub attempt: u32,
    pub tx_hash: Option<B256>,
    pub status: TxStatus,
    pub max_fee_per_gas: U256,
    pub max_priority_fee_per_gas: U256,
    pub gas_limit: u64,
    pub created_at: u64,
    pub updated_at: u64,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TxAttemptRequest {
    pub flow: L1Flow,
    pub operation_id: String,
    pub signer: Address,
    pub nonce: u64,
    pub gas_limit: u64,
    pub max_fee_per_gas: U256,
    pub max_priority_fee_per_gas: U256,
    pub now: u64,
}

impl TxAttempt {
    pub fn new(request: TxAttemptRequest) -> Self {
        Self {
            flow: request.flow,
            operation_id: request.operation_id,
            signer: request.signer,
            nonce: request.nonce,
            attempt: 0,
            tx_hash: None,
            status: TxStatus::Created,
            max_fee_per_gas: request.max_fee_per_gas,
            max_priority_fee_per_gas: request.max_priority_fee_per_gas,
            gas_limit: request.gas_limit,
            created_at: request.now,
            updated_at: request.now,
            last_error: None,
        }
    }

    pub fn mark_submitted(&mut self, tx_hash: B256, now: u64) {
        self.tx_hash = Some(tx_hash);
        self.status = TxStatus::Submitted;
        self.updated_at = now;
    }

    pub fn mark_failed(&mut self, error: impl Into<String>, now: u64) {
        self.status = TxStatus::Failed;
        self.last_error = Some(error.into());
        self.updated_at = now;
    }

    pub fn replacement_attempt(&self, policy: ReplacementPolicy, now: u64) -> Self {
        let (max_fee_per_gas, max_priority_fee_per_gas) =
            policy.bump(self.max_fee_per_gas, self.max_priority_fee_per_gas);

        let mut next = self.clone();
        next.attempt += 1;
        next.tx_hash = None;
        next.status = TxStatus::Created;
        next.max_fee_per_gas = max_fee_per_gas;
        next.max_priority_fee_per_gas = max_priority_fee_per_gas;
        next.updated_at = now;
        next.last_error = None;
        next
    }
}

/// Per-signer nonce state, including what we last observed from the chain and
/// what we have reserved locally but not yet mined.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NonceState {
    pub signer: Address,
    pub chain_latest: u64,
    pub chain_pending: u64,
    pub next_local: u64,
    pub reserved: BTreeMap<u64, String>,
    pub updated_at: u64,
}

impl NonceState {
    pub fn new(signer: Address, chain_latest: u64, chain_pending: u64, now: u64) -> Self {
        let next_local = chain_latest.max(chain_pending);
        Self {
            signer,
            chain_latest,
            chain_pending,
            next_local,
            reserved: BTreeMap::new(),
            updated_at: now,
        }
    }

    pub fn reconcile(&mut self, chain_latest: u64, chain_pending: u64, now: u64) {
        self.chain_latest = chain_latest;
        self.chain_pending = chain_pending;
        self.next_local = self.next_local.max(chain_latest.max(chain_pending));
        self.reserved.retain(|nonce, _| *nonce >= chain_latest);
        self.updated_at = now;
    }

    pub fn reserve(&mut self, operation_id: impl Into<String>, now: u64) -> u64 {
        let nonce = self.next_available_nonce();
        self.reserved.insert(nonce, operation_id.into());
        self.next_local = nonce + 1;
        self.updated_at = now;
        nonce
    }

    pub fn release(&mut self, nonce: u64, now: u64) {
        self.reserved.remove(&nonce);
        self.updated_at = now;
    }

    pub fn has_pending_gap(&self) -> bool {
        self.chain_pending > self.chain_latest || !self.reserved.is_empty()
    }

    fn next_available_nonce(&self) -> u64 {
        let mut nonce = self
            .next_local
            .max(self.chain_latest.max(self.chain_pending));
        while self.reserved.contains_key(&nonce) {
            nonce += 1;
        }
        nonce
    }
}

/// EIP-1559 replacement policy. Defaults should be stricter than the common
/// 10% txpool replacement threshold.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplacementPolicy {
    pub bump_bps: u64,
    pub min_priority_fee_bump_wei: u128,
    pub max_fee_cap_wei: u128,
    pub max_priority_fee_cap_wei: u128,
}

impl Default for ReplacementPolicy {
    fn default() -> Self {
        Self {
            bump_bps: 1250,                           // +12.5%
            min_priority_fee_bump_wei: 1_000_000_000, // 1 gwei
            max_fee_cap_wei: 100_000_000_000,         // 100 gwei
            max_priority_fee_cap_wei: 10_000_000_000, // 10 gwei
        }
    }
}

impl ReplacementPolicy {
    pub fn bump(&self, max_fee: U256, priority_fee: U256) -> (U256, U256) {
        let max_fee_bumped =
            bump_u256_bps(max_fee, self.bump_bps).min(U256::from(self.max_fee_cap_wei));
        let priority_bumped = bump_u256_bps(priority_fee, self.bump_bps)
            .max(priority_fee + U256::from(self.min_priority_fee_bump_wei))
            .min(U256::from(self.max_priority_fee_cap_wei));
        (max_fee_bumped, priority_bumped)
    }
}

fn bump_u256_bps(value: U256, bump_bps: u64) -> U256 {
    value + ((value * U256::from(bump_bps)) / U256::from(10_000u64))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BatchState {
    pub l2_block_number: u64,
    pub state_root: B256,
    pub transactions_root: B256,
    pub signer: Address,
    pub latest_attempt: Option<TxAttempt>,
    pub submitted_l1_block: Option<u64>,
    pub completed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueueState {
    pub withdrawal_id: B256,
    pub batch_l2_block_number: u64,
    pub signer: Address,
    pub latest_attempt: Option<TxAttempt>,
    pub queued_l1_block: Option<u64>,
    pub completed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FinalizerState {
    pub withdrawal_id: B256,
    pub challenge_period_end: u64,
    pub signer: Address,
    pub latest_attempt: Option<TxAttempt>,
    pub finalized_l1_block: Option<u64>,
    pub completed: bool,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum L1TxManagerError {
    #[error("signer {0:?} has insufficient balance: balance={1}, required={2}")]
    InsufficientBalance(Address, U256, U256),
    #[error("nonce {0} is already reserved")]
    NonceAlreadyReserved(u64),
    #[error("operation is already completed")]
    AlreadyCompleted,
}

pub fn max_tx_cost(gas_limit: u64, max_fee_per_gas: U256, value: U256) -> U256 {
    U256::from(gas_limit) * max_fee_per_gas + value
}

pub fn has_sufficient_balance(
    balance: U256,
    gas_limit: u64,
    max_fee_per_gas: U256,
    value: U256,
) -> bool {
    balance >= max_tx_cost(gas_limit, max_fee_per_gas, value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::{address, b256};

    fn make_attempt(flow: L1Flow, nonce: u64) -> TxAttempt {
        let signer = address!("0000000000000000000000000000000000000001");
        TxAttempt::new(TxAttemptRequest {
            flow,
            operation_id: format!("{flow:?}:{nonce}"),
            signer,
            nonce,
            gas_limit: 200_000,
            max_fee_per_gas: U256::from(30_000_000_000u128),
            max_priority_fee_per_gas: U256::from(3_000_000_000u128),
            now: 100,
        })
    }

    #[test]
    fn nonce_state_reserves_and_reconciles() {
        let signer = address!("0000000000000000000000000000000000000001");
        let mut state = NonceState::new(signer, 10, 12, 1);
        assert_eq!(state.reserve("a", 2), 12);
        assert_eq!(state.reserve("b", 3), 13);
        assert!(state.has_pending_gap());
        state.reconcile(13, 14, 4);
        assert!(!state.reserved.contains_key(&12));
        assert!(state.next_local >= 14);
    }

    #[test]
    fn replacement_policy_bumps_above_minimum() {
        let policy = ReplacementPolicy::default();
        let (max_fee, priority) = policy.bump(
            U256::from(30_000_000_000u128),
            U256::from(3_000_000_000u128),
        );
        assert!(max_fee > U256::from(30_000_000_000u128));
        assert!(priority >= U256::from(4_000_000_000u128));
    }

    #[test]
    fn balance_check_uses_max_fee_cap() {
        let required = max_tx_cost(200_000, U256::from(30_000_000_000u128), U256::ZERO);
        assert_eq!(required, U256::from(6_000_000_000_000_000u128));
        assert!(!has_sufficient_balance(
            U256::from(2_000_000_000_000_000u128),
            200_000,
            U256::from(30_000_000_000u128),
            U256::ZERO
        ));
    }

    #[test]
    fn states_hold_latest_attempt() {
        let signer = address!("0000000000000000000000000000000000000001");
        let attempt = TxAttempt::new(TxAttemptRequest {
            flow: L1Flow::Batch,
            operation_id: "batch:100".to_string(),
            signer,
            nonce: 7,
            gas_limit: 181_231,
            max_fee_per_gas: U256::from(30_000_000_000u128),
            max_priority_fee_per_gas: U256::from(3_000_000_000u128),
            now: 1,
        });
        let state = BatchState {
            l2_block_number: 100,
            state_root: b256!("1111111111111111111111111111111111111111111111111111111111111111"),
            transactions_root: b256!(
                "2222222222222222222222222222222222222222222222222222222222222222"
            ),
            signer,
            latest_attempt: Some(attempt),
            submitted_l1_block: None,
            completed: false,
        };
        assert_eq!(state.latest_attempt.unwrap().nonce, 7);
    }

    #[test]
    fn tx_status_terminal_and_nonce_blocking_are_explicit() {
        assert!(!TxStatus::Created.is_terminal());
        assert!(!TxStatus::Created.blocks_nonce());
        assert!(TxStatus::Signed.blocks_nonce());
        assert!(TxStatus::Submitted.blocks_nonce());
        assert!(TxStatus::Pending.blocks_nonce());
        assert!(TxStatus::MinedSuccess.is_terminal());
        assert!(TxStatus::MinedReverted.is_terminal());
        assert!(TxStatus::Failed.is_terminal());
        assert!(!TxStatus::Failed.blocks_nonce());
    }

    #[test]
    fn submitted_and_failed_attempts_keep_audit_fields() {
        let mut attempt = make_attempt(L1Flow::Queue, 44);
        let hash = b256!("abababababababababababababababababababababababababababababababab");

        attempt.mark_submitted(hash, 101);
        assert_eq!(attempt.tx_hash, Some(hash));
        assert_eq!(attempt.status, TxStatus::Submitted);
        assert_eq!(attempt.updated_at, 101);

        attempt.mark_failed("rpc timeout", 102);
        assert_eq!(attempt.status, TxStatus::Failed);
        assert_eq!(attempt.last_error.as_deref(), Some("rpc timeout"));
        assert_eq!(attempt.updated_at, 102);
    }

    #[test]
    fn replacement_attempt_preserves_identity_and_clears_submission_fields() {
        let mut attempt = make_attempt(L1Flow::Finalizer, 88);
        attempt.mark_submitted(
            b256!("1111111111111111111111111111111111111111111111111111111111111111"),
            101,
        );
        attempt.mark_failed("underpriced", 102);

        let replacement = attempt.replacement_attempt(ReplacementPolicy::default(), 103);
        assert_eq!(replacement.flow, attempt.flow);
        assert_eq!(replacement.operation_id, attempt.operation_id);
        assert_eq!(replacement.signer, attempt.signer);
        assert_eq!(replacement.nonce, attempt.nonce);
        assert_eq!(replacement.attempt, attempt.attempt + 1);
        assert_eq!(replacement.tx_hash, None);
        assert_eq!(replacement.status, TxStatus::Created);
        assert_eq!(replacement.last_error, None);
        assert_eq!(replacement.created_at, attempt.created_at);
        assert_eq!(replacement.updated_at, 103);
        assert!(replacement.max_fee_per_gas > attempt.max_fee_per_gas);
        assert!(replacement.max_priority_fee_per_gas > attempt.max_priority_fee_per_gas);
    }

    #[test]
    fn replacement_policy_respects_fee_caps() {
        let policy = ReplacementPolicy {
            bump_bps: 5000,
            min_priority_fee_bump_wei: 10_000_000_000,
            max_fee_cap_wei: 35_000_000_000,
            max_priority_fee_cap_wei: 5_000_000_000,
        };

        let (max_fee, priority) = policy.bump(
            U256::from(34_000_000_000u128),
            U256::from(4_900_000_000u128),
        );
        assert_eq!(max_fee, U256::from(35_000_000_000u128));
        assert_eq!(priority, U256::from(5_000_000_000u128));
    }

    #[test]
    fn nonce_release_does_not_reuse_lower_nonce_after_local_cursor_advanced() {
        let signer = address!("0000000000000000000000000000000000000001");
        let mut state = NonceState::new(signer, 5, 5, 1);
        let first = state.reserve("first", 2);
        let second = state.reserve("second", 3);

        state.release(first, 4);
        let third = state.reserve("third", 5);
        assert_eq!(first, 5);
        assert_eq!(second, 6);
        assert_eq!(third, 7);
    }

    #[test]
    fn reconcile_removes_mined_reservations_below_latest_nonce() {
        let signer = address!("0000000000000000000000000000000000000001");
        let mut state = NonceState::new(signer, 1, 1, 1);
        state.reserve("one", 2);
        state.reserve("two", 3);
        state.reserve("three", 4);

        state.reconcile(3, 3, 5);
        assert!(!state.reserved.contains_key(&1));
        assert!(!state.reserved.contains_key(&2));
        assert!(state.reserved.contains_key(&3));
    }

    #[test]
    fn max_tx_cost_includes_value_transfer() {
        let cost = max_tx_cost(
            21_000,
            U256::from(20_000_000_000u128),
            U256::from(1_000_000_000_000_000_000u128),
        );
        assert_eq!(cost, U256::from(1_000_420_000_000_000_000u128));
    }
}
