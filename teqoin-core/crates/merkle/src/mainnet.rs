//! Mainnet General Merkle V1.
//!
//! This module is intentionally separate from the legacy testnet tree in
//! `crate::MerkleTree`. The legacy tree sorts sibling hashes and promotes odd
//! nodes; mainnet V1 is positional, domain-separated, and sentinel-padded.

use alloy_primitives::B256;
use teqoin_types::TeQoinError;

use crate::keccak256;

pub const LEAF_DOMAIN_PREIMAGE_V1: &[u8] = b"TEQOIN_MERKLE_LEAF_V1";
pub const NODE_DOMAIN_PREIMAGE_V1: &[u8] = b"TEQOIN_MERKLE_NODE_V1";
pub const EMPTY_LEAF_PREIMAGE_V1: &[u8] = b"TEQOIN_MERKLE_EMPTY_V1";
pub const MAX_DEPTH_V1: usize = 32;
pub const MAX_LEAVES_V1: u64 = 1u64 << MAX_DEPTH_V1;

#[inline]
pub fn leaf_domain_v1() -> B256 {
    keccak256(LEAF_DOMAIN_PREIMAGE_V1)
}

#[inline]
pub fn node_domain_v1() -> B256 {
    keccak256(NODE_DOMAIN_PREIMAGE_V1)
}

#[inline]
pub fn empty_leaf_v1() -> B256 {
    keccak256(EMPTY_LEAF_PREIMAGE_V1)
}

#[inline]
pub fn hash_leaf_v1(payload_hash: B256) -> B256 {
    let mut encoded = [0u8; 64];
    encoded[..32].copy_from_slice(leaf_domain_v1().as_slice());
    encoded[32..].copy_from_slice(payload_hash.as_slice());
    keccak256(&encoded)
}

#[inline]
pub fn hash_node_v1(left: B256, right: B256) -> B256 {
    let mut encoded = [0u8; 96];
    encoded[..32].copy_from_slice(node_domain_v1().as_slice());
    encoded[32..64].copy_from_slice(left.as_slice());
    encoded[64..].copy_from_slice(right.as_slice());
    keccak256(&encoded)
}

pub fn depth_v1(leaf_count: usize) -> Result<usize, TeQoinError> {
    if leaf_count == 0 {
        return Err(error("empty mainnet Merkle tree"));
    }
    if (leaf_count as u64) > MAX_LEAVES_V1 {
        return Err(error("mainnet Merkle tree exceeds maximum depth"));
    }
    Ok(usize::BITS as usize - (leaf_count - 1).leading_zeros() as usize)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MainnetMerkleTreeV1 {
    layers: Vec<Vec<B256>>,
    leaf_count: usize,
}

impl MainnetMerkleTreeV1 {
    /// Build from application payload hashes. Each payload is wrapped once in
    /// the canonical Merkle leaf domain before constructing the tree.
    pub fn from_payload_hashes(payload_hashes: &[B256]) -> Result<Self, TeQoinError> {
        let leaves = payload_hashes.iter().copied().map(hash_leaf_v1).collect();
        Self::from_leaf_hashes(leaves)
    }

    /// Build from already domain-wrapped General Merkle V1 leaves.
    pub fn from_leaf_hashes(leaf_hashes: Vec<B256>) -> Result<Self, TeQoinError> {
        let leaf_count = leaf_hashes.len();
        let depth = depth_v1(leaf_count)?;
        let width = 1usize
            .checked_shl(depth as u32)
            .ok_or_else(|| error("mainnet Merkle width overflow"))?;

        let mut leaves = leaf_hashes;
        leaves.resize(width, empty_leaf_v1());
        let mut layers = vec![leaves.clone()];
        let mut current = leaves;
        while current.len() > 1 {
            let next: Vec<B256> = current
                .chunks_exact(2)
                .map(|pair| hash_node_v1(pair[0], pair[1]))
                .collect();
            layers.push(next.clone());
            current = next;
        }
        Ok(Self { layers, leaf_count })
    }

    pub fn root(&self) -> B256 {
        self.layers.last().expect("non-empty tree")[0]
    }

    pub fn leaf_count(&self) -> usize {
        self.leaf_count
    }

    pub fn leaf_hashes(&self) -> &[B256] {
        &self.layers[0][..self.leaf_count]
    }

    pub fn proof(&self, index: usize) -> Result<Vec<B256>, TeQoinError> {
        if index >= self.leaf_count {
            return Err(error("mainnet Merkle proof index out of range"));
        }
        let mut path = index;
        let mut proof = Vec::with_capacity(self.layers.len().saturating_sub(1));
        for layer in &self.layers[..self.layers.len() - 1] {
            proof.push(layer[path ^ 1]);
            path >>= 1;
        }
        Ok(proof)
    }

    pub fn verify(&self, leaf: B256, index: usize, proof: &[B256]) -> Result<bool, TeQoinError> {
        verify_proof_v1(self.root(), leaf, index, self.leaf_count, proof)
    }
}

pub fn verify_proof_v1(
    root: B256,
    leaf: B256,
    index: usize,
    leaf_count: usize,
    proof: &[B256],
) -> Result<bool, TeQoinError> {
    if index >= leaf_count {
        return Err(error("mainnet Merkle proof index out of range"));
    }
    let depth = depth_v1(leaf_count)?;
    if proof.len() != depth {
        return Err(error("mainnet Merkle proof length mismatch"));
    }
    let mut node = leaf;
    let mut path = index;
    for sibling in proof {
        node = if path & 1 == 0 {
            hash_node_v1(node, *sibling)
        } else {
            hash_node_v1(*sibling, node)
        };
        path >>= 1;
    }
    Ok(node == root)
}

fn error(message: &str) -> TeQoinError {
    TeQoinError::MerkleError(message.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn payloads(count: usize) -> Vec<B256> {
        (0..count)
            .map(|i| {
                let mut encoded = [0u8; 64];
                encoded[..32].copy_from_slice(keccak256(b"leaf").as_slice());
                encoded[56..].copy_from_slice(&(i as u64).to_be_bytes());
                keccak256(&encoded)
            })
            .collect()
    }

    #[test]
    fn domains_match_solidity_vectors() {
        assert_eq!(
            hex::encode(leaf_domain_v1()),
            "5b4403dd1232b247887a1263a0e59bb7a5952ea7cec84fc3ca4f42a708fe051a"
        );
        assert_eq!(
            hex::encode(node_domain_v1()),
            "ad448b3399a2c08d050dd57ff545241b4970538c51ae7dc9cb76c77314ed1e31"
        );
        assert_eq!(
            hex::encode(empty_leaf_v1()),
            "c3e49944f211dc42efcf6c3142c68556457e1763e550a30ce77d51696f5ae724"
        );
    }

    #[test]
    fn positional_proofs_match_every_leaf_for_odd_tree() {
        let tree = MainnetMerkleTreeV1::from_payload_hashes(&payloads(7)).unwrap();
        for (index, leaf) in tree.leaf_hashes().iter().copied().enumerate() {
            let proof = tree.proof(index).unwrap();
            assert!(tree.verify(leaf, index, &proof).unwrap());
            if index ^ 1 < tree.leaf_count() {
                assert!(!tree.verify(leaf, index ^ 1, &proof).unwrap());
            }
        }
    }

    #[test]
    fn sentinel_padding_is_not_last_leaf_duplication() {
        let three = MainnetMerkleTreeV1::from_payload_hashes(&payloads(3)).unwrap();
        let mut duplicated = payloads(3);
        duplicated.push(duplicated[2]);
        let four = MainnetMerkleTreeV1::from_payload_hashes(&duplicated).unwrap();
        assert_ne!(three.root(), four.root());
    }

    #[test]
    fn solidity_parity_matrix_covers_power_and_non_power_widths() {
        let payloads: Vec<B256> = (0..32)
            .map(|index| keccak256(format!("merkle-payload-{index}").as_bytes()))
            .collect();
        let vectors = [
            (
                1,
                "6351d279fbdd9f763038cd75be98d9bb99c4dac3d25f82ae2174403ebc715845",
            ),
            (
                2,
                "f5d03b44d95d5aea4e4ab7de27bbc85c0dfcde1da3b204ceb70d4afc62a1c977",
            ),
            (
                3,
                "526564683baa618d8a07ec14958fd2fac011bfdae51fe2790b728b611698b1a4",
            ),
            (
                4,
                "1e5bfa19997ee6a605a2e96e627a213374b508a754101838282f825e87b660f5",
            ),
            (
                5,
                "8ea2e480bd609685490bd85b0bd9b89d6f3e7501ce514c79bceeeda99acc249f",
            ),
            (
                7,
                "3420e67d927bdf694e48e41217b31aa8961a776178a3b0b192373c92f90d6d9f",
            ),
            (
                8,
                "be2a674364c51da8dc37e953387bafc69bafc53b03810a009ca8a12d1a707a3b",
            ),
            (
                9,
                "cc6d4e2b292ba8592c329e81288a548628901bb81aa507076a1dfb601d1f9f0e",
            ),
            (
                31,
                "2f6d233db0cce0cbfe773b5735779a2dec45fae6a308d7163b18c7581d228f7d",
            ),
            (
                32,
                "efe2c7734e7f09d74d54b2eda91dac7c3e079706e079b54ffb193b54c9234a10",
            ),
        ];
        for (count, expected) in vectors {
            let tree = MainnetMerkleTreeV1::from_payload_hashes(&payloads[..count]).unwrap();
            assert_eq!(hex::encode(tree.root()), expected, "count {count}");
            for index in 0..count {
                assert!(tree
                    .verify(
                        tree.leaf_hashes()[index],
                        index,
                        &tree.proof(index).unwrap()
                    )
                    .unwrap());
            }
        }
    }

    #[test]
    fn malformed_shapes_fail_closed() {
        assert!(MainnetMerkleTreeV1::from_leaf_hashes(vec![]).is_err());
        let tree = MainnetMerkleTreeV1::from_payload_hashes(&payloads(3)).unwrap();
        let proof = tree.proof(0).unwrap();
        assert!(verify_proof_v1(tree.root(), tree.leaf_hashes()[0], 3, 3, &proof).is_err());
        assert!(verify_proof_v1(tree.root(), tree.leaf_hashes()[0], 0, 3, &proof[..1]).is_err());
    }
}
