use alloy_primitives::{Address, B256, U256};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Withdrawal {
    pub withdrawal_id: B256,
    pub token_address: Address,
    pub sender: Address,
    pub recipient: Address,
    pub amount: U256,
    pub l2_block_number: u64,
}

#[derive(Debug, Clone)]
pub struct WithdrawalLeaf {
    pub withdrawal_id: B256,
    pub token_address: Address,
    pub recipient: Address,
    pub amount: U256,
}

impl WithdrawalLeaf {
    pub fn encode(&self) -> Vec<u8> {
        let mut encoded = Vec::with_capacity(104);
        encoded.extend_from_slice(self.withdrawal_id.as_slice());
        encoded.extend_from_slice(self.token_address.as_slice());
        encoded.extend_from_slice(self.recipient.as_slice());

        let amount_bytes = self.amount.to_be_bytes::<32>();
        encoded.extend_from_slice(&amount_bytes);
        encoded
    }
}

impl From<&Withdrawal> for WithdrawalLeaf {
    fn from(w: &Withdrawal) -> Self {
        Self {
            withdrawal_id: w.withdrawal_id,
            token_address: w.token_address,
            recipient: w.recipient,
            amount: w.amount,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::{address, b256};

    #[test]
    fn withdrawal_leaf_encoding_is_fixed_width_and_ordered() {
        let leaf = WithdrawalLeaf {
            withdrawal_id: b256!(
                "1111111111111111111111111111111111111111111111111111111111111111"
            ),
            token_address: address!("2222222222222222222222222222222222222222"),
            recipient: address!("3333333333333333333333333333333333333333"),
            amount: U256::from(0x1234u64),
        };

        let encoded = leaf.encode();
        assert_eq!(encoded.len(), 104);
        assert_eq!(&encoded[0..32], leaf.withdrawal_id.as_slice());
        assert_eq!(&encoded[32..52], leaf.token_address.as_slice());
        assert_eq!(&encoded[52..72], leaf.recipient.as_slice());

        let mut expected_amount = [0u8; 32];
        expected_amount[30] = 0x12;
        expected_amount[31] = 0x34;
        assert_eq!(&encoded[72..104], &expected_amount);
    }

    #[test]
    fn withdrawal_leaf_from_withdrawal_keeps_commitment_fields_only() {
        let withdrawal = Withdrawal {
            withdrawal_id: b256!(
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            ),
            token_address: address!("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
            sender: address!("cccccccccccccccccccccccccccccccccccccccc"),
            recipient: address!("dddddddddddddddddddddddddddddddddddddddd"),
            amount: U256::from(987_654_321u64),
            l2_block_number: 12345,
        };

        let leaf = WithdrawalLeaf::from(&withdrawal);
        assert_eq!(leaf.withdrawal_id, withdrawal.withdrawal_id);
        assert_eq!(leaf.token_address, withdrawal.token_address);
        assert_eq!(leaf.recipient, withdrawal.recipient);
        assert_eq!(leaf.amount, withdrawal.amount);
    }
}
