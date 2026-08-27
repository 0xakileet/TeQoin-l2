use tiny_keccak::{Hasher, Keccak};

pub const LOCAL_KEY_TYPE: u8 = 1;
pub const KECCAK_KEY_TYPE: u8 = 2;
pub const CANNON_STATE_WITNESS_SIZE: usize = 188;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FaultProofError {
    InvalidStateWitnessLength,
}

fn keccak256(parts: &[&[u8]]) -> [u8; 32] {
    let mut hasher = Keccak::v256();
    for part in parts {
        hasher.update(part);
    }
    let mut out = [0u8; 32];
    hasher.finalize(&mut out);
    out
}

pub fn typed_key(key_type: u8, digest: [u8; 32]) -> [u8; 32] {
    let mut key = digest;
    key[0] = key_type;
    key
}

pub fn keccak_preimage_key(preimage: &[u8]) -> [u8; 32] {
    typed_key(KECCAK_KEY_TYPE, keccak256(&[preimage]))
}

pub fn local_ident_key(identifier: [u8; 32]) -> [u8; 32] {
    typed_key(LOCAL_KEY_TYPE, identifier)
}

/// Matches Cannon PreimageKeyLib.localize: H(key || caller || context),
/// with the high byte replaced by the local-key type byte.
pub fn localize_key(key: [u8; 32], caller: [u8; 20], context: [u8; 32]) -> [u8; 32] {
    typed_key(LOCAL_KEY_TYPE, keccak256(&[&key, &caller, &context]))
}

pub fn localize_identifier(identifier: [u8; 32], caller: [u8; 20], context: [u8; 32]) -> [u8; 32] {
    localize_key(local_ident_key(identifier), caller, context)
}

/// Matches Cannon state-v8 hashing: hash the packed 188-byte witness and
/// overwrite the high byte with the VM status.
pub fn cannon_state_hash(witness: &[u8]) -> Result<[u8; 32], FaultProofError> {
    if witness.len() != CANNON_STATE_WITNESS_SIZE {
        return Err(FaultProofError::InvalidStateWitnessLength);
    }
    let exit_code = witness[97];
    let exited = witness[98] != 0;
    let status = if !exited {
        3
    } else if exit_code == 0 {
        0
    } else if exit_code == 1 {
        1
    } else {
        2
    };
    let mut hash = keccak256(&[witness]);
    hash[0] = status;
    Ok(hash)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zero_witness_matches_solidity_golden_vector() {
        let hash = cannon_state_hash(&[0u8; CANNON_STATE_WITNESS_SIZE]).unwrap();
        assert_eq!(
            hex::encode(hash),
            "03e877dc1c5a2a85dd6089e33156ed65691ff9b51e66df91ce0156365dc51819"
        );
    }

    #[test]
    fn state_status_encoding_is_fail_closed() {
        let mut witness = [0u8; CANNON_STATE_WITNESS_SIZE];
        assert_eq!(cannon_state_hash(&witness).unwrap()[0], 3);
        witness[98] = 1;
        assert_eq!(cannon_state_hash(&witness).unwrap()[0], 0);
        witness[97] = 1;
        assert_eq!(cannon_state_hash(&witness).unwrap()[0], 1);
        witness[97] = 2;
        assert_eq!(cannon_state_hash(&witness).unwrap()[0], 2);
    }

    #[test]
    fn key_types_replace_only_the_high_byte() {
        let digest = [0xabu8; 32];
        let key = typed_key(KECCAK_KEY_TYPE, digest);
        assert_eq!(key[0], KECCAK_KEY_TYPE);
        assert_eq!(&key[1..], &digest[1..]);
    }

    #[test]
    fn localization_binds_caller_and_context() {
        let identifier = [7u8; 32];
        let caller_a = [1u8; 20];
        let caller_b = [2u8; 20];
        let context_a = [3u8; 32];
        let context_b = [4u8; 32];
        let key = localize_identifier(identifier, caller_a, context_a);
        assert_eq!(key[0], LOCAL_KEY_TYPE);
        assert_ne!(key, localize_identifier(identifier, caller_b, context_a));
        assert_ne!(key, localize_identifier(identifier, caller_a, context_b));
    }

    #[test]
    fn malformed_state_witness_is_rejected() {
        assert_eq!(
            cannon_state_hash(&[0u8; CANNON_STATE_WITNESS_SIZE - 1]),
            Err(FaultProofError::InvalidStateWitnessLength)
        );
    }
}
