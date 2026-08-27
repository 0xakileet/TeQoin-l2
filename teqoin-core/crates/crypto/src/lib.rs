use alloy_primitives::{Address, B256};
use k256::ecdsa::{RecoveryId, Signature, SigningKey, VerifyingKey};
use teqoin_types::TeQoinError;
use tiny_keccak::{Hasher, Keccak};

/// Recover signer address from message hash + 65-byte signature (r + s + v).
pub fn ecrecover(msg_hash: &B256, signature: &[u8; 65]) -> Result<Address, TeQoinError> {
    let r_s = &signature[..64];
    let v = signature[64];
    let recovery_id = if v >= 27 { v - 27 } else { v };
    let rid = RecoveryId::try_from(recovery_id)
        .map_err(|e| TeQoinError::CryptoError(format!("Invalid recovery id: {e}")))?;
    let sig = Signature::from_slice(r_s)
        .map_err(|e| TeQoinError::CryptoError(format!("Invalid signature: {e}")))?;
    let vk = VerifyingKey::recover_from_prehash(msg_hash.as_slice(), &sig, rid)
        .map_err(|e| TeQoinError::CryptoError(format!("Recovery failed: {e}")))?;

    verifying_key_to_address(&vk)
}

/// Batch verify: returns which signatures are valid.
pub fn batch_verify(
    msg_hashes: &[B256],
    signatures: &[[u8; 65]],
    expected_signers: &[Address],
) -> Vec<bool> {
    msg_hashes
        .iter()
        .zip(signatures.iter())
        .zip(expected_signers.iter())
        .map(|((hash, sig), expected)| match ecrecover(hash, sig) {
            Ok(recovered) => recovered == *expected,
            Err(_) => false,
        })
        .collect()
}

/// Helper: derive Ethereum address from private key bytes.
pub fn private_key_to_address(private_key: &[u8; 32]) -> Result<Address, TeQoinError> {
    let signing_key = SigningKey::from_slice(private_key)
        .map_err(|e| TeQoinError::CryptoError(format!("Invalid private key: {e}")))?;
    verifying_key_to_address(signing_key.verifying_key())
}

fn verifying_key_to_address(verifying_key: &VerifyingKey) -> Result<Address, TeQoinError> {
    let pubkey = verifying_key.to_encoded_point(false);
    let bytes = pubkey.as_bytes();
    if bytes.len() != 65 || bytes[0] != 0x04 {
        return Err(TeQoinError::CryptoError(
            "Invalid uncompressed public key".into(),
        ));
    }

    let mut hasher = Keccak::v256();
    let mut hash = [0u8; 32];
    hasher.update(&bytes[1..]);
    hasher.finalize(&mut hash);

    let mut addr = [0u8; 20];
    addr.copy_from_slice(&hash[12..32]);
    Ok(Address::from(addr))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sign_hash(private_key: &[u8; 32], hash: B256, ethereum_v: bool) -> ([u8; 65], Address) {
        let signing_key = SigningKey::from_slice(private_key).unwrap();
        let expected_address = private_key_to_address(private_key).unwrap();
        let (sig, rid) = signing_key
            .sign_prehash_recoverable(hash.as_slice())
            .unwrap();
        let mut signature = [0u8; 65];
        signature[..64].copy_from_slice(&sig.to_bytes());
        signature[64] = rid.to_byte() + if ethereum_v { 27 } else { 0 };
        (signature, expected_address)
    }

    #[test]
    fn test_ecrecover_real_signature() {
        let private_key_bytes: [u8; 32] = [
            0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e,
            0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c,
            0x1d, 0x1e, 0x1f, 0x20,
        ];

        let signing_key = SigningKey::from_slice(&private_key_bytes).unwrap();
        let expected_address = private_key_to_address(&private_key_bytes).unwrap();

        let mut hasher = Keccak::v256();
        let mut msg_hash = [0u8; 32];
        hasher.update(b"test message");
        hasher.finalize(&mut msg_hash);
        let msg_hash = B256::from(msg_hash);

        let (sig, recovery_id) = signing_key
            .sign_prehash_recoverable(msg_hash.as_slice())
            .unwrap();

        let mut signature = [0u8; 65];
        signature[..64].copy_from_slice(&sig.to_bytes());
        signature[64] = recovery_id.to_byte() + 27;

        let recovered = ecrecover(&msg_hash, &signature).unwrap();
        assert_eq!(recovered, expected_address);
    }

    #[test]
    fn test_ecrecover_wrong_signature_returns_different_address() {
        let private_key_a: [u8; 32] = [0x01; 32];
        let private_key_b: [u8; 32] = [0x02; 32];

        let signing_key_a = SigningKey::from_slice(&private_key_a).unwrap();
        let address_b = private_key_to_address(&private_key_b).unwrap();

        let mut msg_hash = [0u8; 32];
        msg_hash[0] = 0xff;
        let msg_hash = B256::from(msg_hash);

        let (sig, rid) = signing_key_a
            .sign_prehash_recoverable(msg_hash.as_slice())
            .unwrap();
        let mut signature = [0u8; 65];
        signature[..64].copy_from_slice(&sig.to_bytes());
        signature[64] = rid.to_byte() + 27;

        let recovered = ecrecover(&msg_hash, &signature).unwrap();
        assert_ne!(recovered, address_b);
    }

    #[test]
    fn test_batch_verify() {
        let pk: [u8; 32] = [0x03; 32];
        let signing_key = SigningKey::from_slice(&pk).unwrap();
        let address = private_key_to_address(&pk).unwrap();

        let mut hashes = Vec::new();
        let mut sigs = Vec::new();
        let mut addrs = Vec::new();

        for i in 0..5u8 {
            let mut h = [0u8; 32];
            h[0] = i;
            let hash = B256::from(h);
            let (sig, rid) = signing_key
                .sign_prehash_recoverable(hash.as_slice())
                .unwrap();
            let mut s = [0u8; 65];
            s[..64].copy_from_slice(&sig.to_bytes());
            s[64] = rid.to_byte() + 27;

            hashes.push(hash);
            sigs.push(s);
            addrs.push(address);
        }

        let results = batch_verify(&hashes, &sigs, &addrs);
        assert_eq!(results, vec![true; 5]);
    }

    #[test]
    fn ecrecover_accepts_eip155_legacy_v_and_raw_recovery_id() {
        let pk: [u8; 32] = [0x04; 32];
        let hash = B256::from([0x55; 32]);
        let (eth_sig, expected) = sign_hash(&pk, hash, true);
        let (raw_sig, _) = sign_hash(&pk, hash, false);

        assert_eq!(ecrecover(&hash, &eth_sig).unwrap(), expected);
        assert_eq!(ecrecover(&hash, &raw_sig).unwrap(), expected);
    }

    #[test]
    fn ecrecover_rejects_invalid_recovery_id() {
        let hash = B256::from([0x11; 32]);
        let mut signature = [0u8; 65];
        signature[64] = 29;

        assert!(ecrecover(&hash, &signature).is_err());
    }

    #[test]
    fn private_key_to_address_rejects_zero_key() {
        assert!(private_key_to_address(&[0u8; 32]).is_err());
    }

    #[test]
    fn changed_message_hash_does_not_verify_against_expected_signer() {
        let pk: [u8; 32] = [0x05; 32];
        let original_hash = B256::from([0x01; 32]);
        let changed_hash = B256::from([0x02; 32]);
        let (signature, expected) = sign_hash(&pk, original_hash, true);

        let results = batch_verify(&[changed_hash], &[signature], &[expected]);
        assert_eq!(results, vec![false]);
    }

    #[test]
    fn batch_verify_returns_shortest_input_length() {
        let pk: [u8; 32] = [0x06; 32];
        let hash = B256::from([0x33; 32]);
        let (signature, expected) = sign_hash(&pk, hash, true);

        let results = batch_verify(&[hash, B256::from([0x44; 32])], &[signature], &[expected]);
        assert_eq!(results, vec![true]);
    }
}
