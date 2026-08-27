use alloy_primitives::{address, B256, U256};
use teqoin_batch_codec::{
    compute_transactions_root, encode::encode_batch, hash_batch, Batch, WithdrawalData,
};
use teqoin_merkle::MerkleTree;

fn main() {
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
        version: teqoin_batch_codec::BATCH_VERSION,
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
    println!("size={}", encoded.len());
    println!("hash=0x{}", hex::encode(hash_batch(&encoded)));
    println!("tx_root=0x{}", hex::encode(batch.transactions_root));
    println!("wd_root=0x{}", hex::encode(batch.withdrawals_root));
    println!("encoded=0x{}", hex::encode(encoded));
}
