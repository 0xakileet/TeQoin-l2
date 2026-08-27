use thiserror::Error;

#[derive(Error, Debug)]
pub enum TeQoinError {
    #[error("Merkle tree error: {0}")]
    MerkleError(String),
    #[error("Compression error: {0}")]
    CompressionError(String),
    #[error("Crypto error: {0}")]
    CryptoError(String),
    #[error("Invalid input: {0}")]
    InvalidInput(String),
}
