use alloy_primitives::B256;
use teqoin_types::{TeQoinError, WithdrawalLeaf};
use tiny_keccak::{Hasher, Keccak};

pub mod mainnet;

pub const TRACE_LEAF_DOMAIN_V1: &[u8] = b"TEQOIN_TRACE_LEAF_V1";
pub const TRACE_NODE_DOMAIN_V1: &[u8] = b"TEQOIN_TRACE_NODE_V1";
pub const TRACE_ROOT_DOMAIN_V1: &[u8] = b"TEQOIN_TRACE_ROOT_V1";

#[inline(always)]
pub fn keccak256(data: &[u8]) -> B256 {
    let mut hasher = Keccak::v256();
    let mut output = [0u8; 32];
    hasher.update(data);
    hasher.finalize(&mut output);
    B256::from(output)
}

#[inline(always)]
pub fn hash_leaf(data: &[u8]) -> B256 {
    let inner = keccak256(data);
    keccak256(inner.as_slice())
}

#[inline(always)]
pub fn hash_pair(a: B256, b: B256) -> B256 {
    let mut combined = [0u8; 64];
    if a.as_slice() <= b.as_slice() {
        combined[..32].copy_from_slice(a.as_slice());
        combined[32..].copy_from_slice(b.as_slice());
    } else {
        combined[..32].copy_from_slice(b.as_slice());
        combined[32..].copy_from_slice(a.as_slice());
    }
    keccak256(&combined)
}

#[derive(Debug, Clone)]
pub struct MerkleTree {
    layers: Vec<Vec<B256>>,
    leaf_hashes: Vec<B256>,
}

impl MerkleTree {
    pub fn from_leaves(leaves: &[Vec<u8>]) -> Result<Self, TeQoinError> {
        if leaves.is_empty() {
            return Err(TeQoinError::MerkleError("Empty leaves".into()));
        }
        let leaf_hashes: Vec<B256> = leaves.iter().map(|l| keccak256(l)).collect();
        Self::from_hashes(leaf_hashes)
    }

    pub fn from_hashes(leaf_hashes: Vec<B256>) -> Result<Self, TeQoinError> {
        if leaf_hashes.is_empty() {
            return Err(TeQoinError::MerkleError("Empty leaves".into()));
        }
        let mut layers: Vec<Vec<B256>> = Vec::new();
        let mut current_layer = leaf_hashes.clone();
        layers.push(current_layer.clone());

        while current_layer.len() > 1 {
            let mut next_layer = Vec::with_capacity(current_layer.len().div_ceil(2));
            let mut i = 0;
            while i < current_layer.len() {
                if i + 1 < current_layer.len() {
                    next_layer.push(hash_pair(current_layer[i], current_layer[i + 1]));
                } else {
                    next_layer.push(current_layer[i]);
                }
                i += 2;
            }
            layers.push(next_layer.clone());
            current_layer = next_layer;
        }
        Ok(Self {
            layers,
            leaf_hashes,
        })
    }

    pub fn from_withdrawals(withdrawals: &[WithdrawalLeaf]) -> Result<Self, TeQoinError> {
        let leaf_hashes: Vec<B256> = withdrawals.iter().map(|w| hash_leaf(&w.encode())).collect();
        Self::from_hashes(leaf_hashes)
    }

    pub fn root(&self) -> B256 {
        self.layers
            .last()
            .and_then(|l| l.first().copied())
            .unwrap_or(B256::ZERO)
    }

    pub fn root_hex(&self) -> String {
        format!("0x{}", hex::encode(self.root().as_slice()))
    }

    pub fn proof(&self, leaf_index: usize) -> Result<Vec<B256>, TeQoinError> {
        if leaf_index >= self.leaf_hashes.len() {
            return Err(TeQoinError::MerkleError(format!(
                "Index {} out of bounds ({})",
                leaf_index,
                self.leaf_hashes.len()
            )));
        }
        let mut proof = Vec::new();
        let mut idx = leaf_index;
        for layer in &self.layers[..self.layers.len().saturating_sub(1)] {
            let sibling_idx = if idx.is_multiple_of(2) {
                idx + 1
            } else {
                idx - 1
            };
            if sibling_idx < layer.len() {
                proof.push(layer[sibling_idx]);
            }
            idx /= 2;
        }
        Ok(proof)
    }

    pub fn proof_for_data(&self, leaf_data: &[u8]) -> Result<Vec<B256>, TeQoinError> {
        let hash = hash_leaf(leaf_data);
        let idx = self
            .leaf_hashes
            .iter()
            .position(|h| *h == hash)
            .ok_or_else(|| TeQoinError::MerkleError("Leaf not found".into()))?;
        self.proof(idx)
    }

    pub fn verify(&self, leaf_hash: B256, proof: &[B256]) -> bool {
        verify_proof(leaf_hash, proof, self.root())
    }

    pub fn leaf_count(&self) -> usize {
        self.leaf_hashes.len()
    }
    pub fn leaves(&self) -> &[B256] {
        &self.leaf_hashes
    }
}

pub fn verify_proof(leaf: B256, proof: &[B256], root: B256) -> bool {
    let mut computed = leaf;
    for sibling in proof {
        computed = hash_pair(computed, *sibling);
    }
    computed == root
}

#[inline(always)]
pub fn hash_trace_leaf_v1(step: u64, state_hash: B256) -> B256 {
    let mut encoded = Vec::with_capacity(TRACE_LEAF_DOMAIN_V1.len() + 8 + 32);
    encoded.extend_from_slice(TRACE_LEAF_DOMAIN_V1);
    encoded.extend_from_slice(&step.to_be_bytes());
    encoded.extend_from_slice(state_hash.as_slice());
    keccak256(&encoded)
}

#[inline(always)]
pub fn hash_trace_node_v1(left: B256, right: B256) -> B256 {
    let mut encoded = Vec::with_capacity(TRACE_NODE_DOMAIN_V1.len() + 64);
    encoded.extend_from_slice(TRACE_NODE_DOMAIN_V1);
    encoded.extend_from_slice(left.as_slice());
    encoded.extend_from_slice(right.as_slice());
    keccak256(&encoded)
}

#[inline(always)]
pub fn hash_trace_root_v1(trace_length: u64, merkle_root: B256) -> B256 {
    let mut encoded = Vec::with_capacity(TRACE_ROOT_DOMAIN_V1.len() + 8 + 32);
    encoded.extend_from_slice(TRACE_ROOT_DOMAIN_V1);
    encoded.extend_from_slice(&trace_length.to_be_bytes());
    encoded.extend_from_slice(merkle_root.as_slice());
    keccak256(&encoded)
}

#[derive(Debug, Clone)]
pub struct ExecutionTraceTreeV1 {
    layers: Vec<Vec<B256>>,
    trace_length: usize,
}

impl ExecutionTraceTreeV1 {
    pub fn from_state_hashes(state_hashes: &[B256]) -> Result<Self, TeQoinError> {
        if state_hashes.is_empty() {
            return Err(TeQoinError::MerkleError("Empty execution trace".into()));
        }
        let trace_length = state_hashes.len();
        let width = trace_length.next_power_of_two();
        let mut leaves = Vec::with_capacity(width);
        for (step, state_hash) in state_hashes.iter().copied().enumerate() {
            leaves.push(hash_trace_leaf_v1(step as u64, state_hash));
        }
        leaves.resize(width, B256::ZERO);

        let mut layers = vec![leaves.clone()];
        let mut current = leaves;
        while current.len() > 1 {
            let next: Vec<B256> = current
                .chunks_exact(2)
                .map(|pair| hash_trace_node_v1(pair[0], pair[1]))
                .collect();
            layers.push(next.clone());
            current = next;
        }
        Ok(Self {
            layers,
            trace_length,
        })
    }

    pub fn root(&self) -> B256 {
        hash_trace_root_v1(self.trace_length as u64, self.layers.last().unwrap()[0])
    }

    pub fn trace_length(&self) -> usize {
        self.trace_length
    }

    pub fn proof(&self, step: usize) -> Result<Vec<B256>, TeQoinError> {
        if step >= self.trace_length {
            return Err(TeQoinError::MerkleError("Trace step out of bounds".into()));
        }
        let mut index = step;
        let mut proof = Vec::with_capacity(self.layers.len().saturating_sub(1));
        for layer in &self.layers[..self.layers.len() - 1] {
            proof.push(layer[index ^ 1]);
            index >>= 1;
        }
        Ok(proof)
    }
}

pub fn verify_trace_proof_v1(
    step: u64,
    state_hash: B256,
    proof: &[B256],
    root: B256,
    trace_length: u64,
) -> bool {
    if trace_length == 0 || step >= trace_length || proof.len() >= 64 {
        return false;
    }
    let expected_depth = (trace_length.next_power_of_two().trailing_zeros()) as usize;
    if proof.len() != expected_depth {
        return false;
    }
    let mut computed = hash_trace_leaf_v1(step, state_hash);
    let mut index = step;
    for sibling in proof {
        computed = if index & 1 == 0 {
            hash_trace_node_v1(computed, *sibling)
        } else {
            hash_trace_node_v1(*sibling, computed)
        };
        index >>= 1;
    }
    hash_trace_root_v1(trace_length, computed) == root
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::{address, U256};

    fn make_leaf(id: u8, amount: u64) -> WithdrawalLeaf {
        let mut wid = [0u8; 32];
        wid[31] = id;
        WithdrawalLeaf {
            withdrawal_id: B256::from(wid),
            token_address: address!("0000000000000000000000000000000000000001"),
            recipient: address!("0000000000000000000000000000000000000002"),
            amount: U256::from(amount),
        }
    }

    #[test]
    fn test_tree_and_proofs() {
        let leaves: Vec<WithdrawalLeaf> = (1..=10).map(|i| make_leaf(i, i as u64 * 1000)).collect();
        let tree = MerkleTree::from_withdrawals(&leaves).unwrap();
        assert_eq!(tree.leaf_count(), 10);
        for (i, leaf) in leaves.iter().enumerate() {
            let proof = tree.proof(i).unwrap();
            let leaf_hash = hash_leaf(&leaf.encode());
            assert!(
                tree.verify(leaf_hash, &proof),
                "Proof failed for leaf {}",
                i
            );
        }
    }

    #[test]
    fn test_invalid_proof() {
        let leaves: Vec<WithdrawalLeaf> = (1..=4).map(|i| make_leaf(i, i as u64 * 1000)).collect();
        let tree = MerkleTree::from_withdrawals(&leaves).unwrap();
        let proof = tree.proof(0).unwrap();
        let wrong_hash = hash_leaf(&leaves[1].encode());
        assert!(!tree.verify(wrong_hash, &proof));
    }

    #[test]
    fn empty_tree_is_rejected() {
        assert!(MerkleTree::from_leaves(&[]).is_err());
        assert!(MerkleTree::from_hashes(vec![]).is_err());
    }

    #[test]
    fn single_leaf_root_is_leaf_hash_and_proof_is_empty() {
        let leaf = make_leaf(1, 1000);
        let leaf_hash = hash_leaf(&leaf.encode());
        let tree = MerkleTree::from_withdrawals(&[leaf]).unwrap();

        assert_eq!(tree.root(), leaf_hash);
        assert!(tree.proof(0).unwrap().is_empty());
        assert!(tree.verify(leaf_hash, &[]));
    }

    #[test]
    fn odd_leaf_count_proofs_verify() {
        let leaves: Vec<WithdrawalLeaf> = (1..=5).map(|i| make_leaf(i, i as u64 * 1000)).collect();
        let tree = MerkleTree::from_withdrawals(&leaves).unwrap();

        for (i, leaf) in leaves.iter().enumerate() {
            let proof = tree.proof(i).unwrap();
            assert!(verify_proof(hash_leaf(&leaf.encode()), &proof, tree.root()));
        }
    }

    #[test]
    fn proof_out_of_bounds_is_error() {
        let leaves: Vec<WithdrawalLeaf> = (1..=2).map(|i| make_leaf(i, i as u64 * 1000)).collect();
        let tree = MerkleTree::from_withdrawals(&leaves).unwrap();

        assert!(tree.proof(2).is_err());
    }

    #[test]
    fn proof_for_data_finds_existing_leaf_and_rejects_missing_leaf() {
        let leaves: Vec<WithdrawalLeaf> = (1..=3).map(|i| make_leaf(i, i as u64 * 1000)).collect();
        let tree = MerkleTree::from_withdrawals(&leaves).unwrap();
        let leaf_data = leaves[2].encode();

        let proof = tree.proof_for_data(&leaf_data).unwrap();
        assert!(tree.verify(hash_leaf(&leaf_data), &proof));
        assert!(tree.proof_for_data(b"not-in-tree").is_err());
    }

    #[test]
    fn pair_hashing_is_order_independent() {
        let a = keccak256(b"a");
        let b = keccak256(b"b");

        assert_eq!(hash_pair(a, b), hash_pair(b, a));
    }

    #[test]
    fn execution_trace_proofs_are_positional_and_verify() {
        let states: Vec<B256> = (0..7).map(|i| keccak256(&[i])).collect();
        let tree = ExecutionTraceTreeV1::from_state_hashes(&states).unwrap();
        assert_eq!(tree.trace_length(), 7);
        for (step, state) in states.iter().copied().enumerate() {
            let proof = tree.proof(step).unwrap();
            assert!(verify_trace_proof_v1(
                step as u64,
                state,
                &proof,
                tree.root(),
                states.len() as u64
            ));
            assert!(!verify_trace_proof_v1(
                (step ^ 1) as u64,
                state,
                &proof,
                tree.root(),
                states.len() as u64
            ));
        }
    }

    #[test]
    fn execution_trace_rejects_wrong_root_length_and_step() {
        let states = vec![keccak256(b"s0"), keccak256(b"s1"), keccak256(b"s2")];
        let tree = ExecutionTraceTreeV1::from_state_hashes(&states).unwrap();
        let proof = tree.proof(1).unwrap();
        assert!(!verify_trace_proof_v1(1, states[1], &proof, B256::ZERO, 3));
        assert!(!verify_trace_proof_v1(1, states[1], &proof, tree.root(), 4));
        assert!(!verify_trace_proof_v1(3, states[1], &proof, tree.root(), 3));
        assert!(tree.proof(3).is_err());
    }

    #[test]
    fn execution_trace_v1_cross_language_golden_root() {
        let states = vec![
            keccak256(b"s0"),
            keccak256(b"s1"),
            keccak256(b"s2"),
            keccak256(b"s3"),
        ];
        let tree = ExecutionTraceTreeV1::from_state_hashes(&states).unwrap();
        assert_eq!(
            hex::encode(tree.root()),
            "d9889aec22485225ab4fdeac16c7e30c7fb50024940fc8be15945c47d9cad6dd"
        );
    }

    #[test]
    fn tampered_proof_fails() {
        let leaves: Vec<WithdrawalLeaf> = (1..=4).map(|i| make_leaf(i, i as u64 * 1000)).collect();
        let tree = MerkleTree::from_withdrawals(&leaves).unwrap();
        let mut proof = tree.proof(0).unwrap();
        proof[0] = keccak256(b"tampered");

        assert!(!tree.verify(hash_leaf(&leaves[0].encode()), &proof));
    }

    #[test]
    fn root_hex_matches_root_bytes() {
        let leaves: Vec<WithdrawalLeaf> = (1..=2).map(|i| make_leaf(i, i as u64 * 1000)).collect();
        let tree = MerkleTree::from_withdrawals(&leaves).unwrap();

        assert_eq!(tree.root_hex(), format!("0x{}", hex::encode(tree.root())));
        assert_eq!(tree.leaves().len(), 2);
    }
}
