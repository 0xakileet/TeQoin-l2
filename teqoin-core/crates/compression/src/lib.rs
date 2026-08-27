use std::io::{Read, Write};
use teqoin_types::{CompressionResult, TeQoinError};

pub fn compress_brotli(data: &[u8], level: u32) -> Result<CompressionResult, TeQoinError> {
    let level = level.min(11);
    let mut output = Vec::with_capacity(data.len());
    {
        let mut compressor = brotli::CompressorWriter::new(&mut output, 4096, level, 22);
        compressor
            .write_all(data)
            .map_err(|e| TeQoinError::CompressionError(e.to_string()))?;
    }
    let raw_size = data.len();
    let compressed_size = output.len();
    let ratio = if raw_size == 0 {
        1.0
    } else {
        compressed_size as f64 / raw_size as f64
    };
    Ok(CompressionResult {
        data: output,
        algorithm: "brotli".into(),
        raw_size,
        compressed_size,
        ratio,
    })
}

pub fn decompress_brotli(data: &[u8]) -> Result<Vec<u8>, TeQoinError> {
    let mut output = Vec::new();
    brotli::Decompressor::new(data, 4096)
        .read_to_end(&mut output)
        .map_err(|e| TeQoinError::CompressionError(format!("Brotli decompress: {}", e)))?;
    Ok(output)
}

pub fn compress_zstd(data: &[u8], level: i32) -> Result<CompressionResult, TeQoinError> {
    let output = zstd::encode_all(data, level)
        .map_err(|e| TeQoinError::CompressionError(format!("Zstd compress: {}", e)))?;
    let raw_size = data.len();
    let compressed_size = output.len();
    let ratio = if raw_size == 0 {
        1.0
    } else {
        compressed_size as f64 / raw_size as f64
    };
    Ok(CompressionResult {
        data: output,
        algorithm: "zstd".into(),
        raw_size,
        compressed_size,
        ratio,
    })
}

pub fn decompress_zstd(data: &[u8]) -> Result<Vec<u8>, TeQoinError> {
    zstd::decode_all(data)
        .map_err(|e| TeQoinError::CompressionError(format!("Zstd decompress: {}", e)))
}

/// Decode zstd data while enforcing the consensus output ceiling.
///
/// `zstd::decode_all` allocates until the frame ends and is therefore unsuitable
/// for untrusted L1 DA. The derivation path must use this bounded variant so a
/// tiny malicious frame cannot expand beyond the committed batch limit.
pub fn decompress_zstd_bounded(data: &[u8], maximum_output: usize) -> Result<Vec<u8>, TeQoinError> {
    let limit = maximum_output
        .checked_add(1)
        .ok_or_else(|| TeQoinError::CompressionError("Zstd output limit overflow".into()))?;
    let decoder = zstd::stream::read::Decoder::new(data)
        .map_err(|e| TeQoinError::CompressionError(format!("Zstd decoder: {e}")))?;
    let mut output = Vec::with_capacity(data.len().min(maximum_output));
    decoder
        .take(limit as u64)
        .read_to_end(&mut output)
        .map_err(|e| TeQoinError::CompressionError(format!("Zstd decompress: {e}")))?;
    if output.len() > maximum_output {
        return Err(TeQoinError::CompressionError(format!(
            "Zstd output exceeds limit of {maximum_output} bytes"
        )));
    }
    Ok(output)
}

pub fn compress_best(data: &[u8]) -> Result<CompressionResult, TeQoinError> {
    let b = compress_brotli(data, 6)?;
    let z = compress_zstd(data, 3)?;
    if b.compressed_size <= z.compressed_size {
        Ok(b)
    } else {
        Ok(z)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_brotli_roundtrip() {
        let data: Vec<u8> = (0..1000).map(|i| (i % 256) as u8).collect();
        let compressed = compress_brotli(&data, 6).unwrap();
        let decompressed = decompress_brotli(&compressed.data).unwrap();
        assert_eq!(data, decompressed);
    }

    #[test]
    fn test_zstd_roundtrip() {
        let data: Vec<u8> = (0..1000).map(|i| (i % 256) as u8).collect();
        let compressed = compress_zstd(&data, 3).unwrap();
        let decompressed = decompress_zstd(&compressed.data).unwrap();
        assert_eq!(data, decompressed);
    }

    #[test]
    fn test_best_picks_smallest() {
        let data = vec![0u8; 10000];
        let result = compress_best(&data).unwrap();
        assert!(result.compressed_size < data.len());
    }

    #[test]
    fn empty_payload_roundtrips_and_reports_safe_ratio() {
        let brotli = compress_brotli(&[], 6).unwrap();
        assert_eq!(brotli.raw_size, 0);
        assert_eq!(brotli.ratio, 1.0);
        assert_eq!(decompress_brotli(&brotli.data).unwrap(), Vec::<u8>::new());

        let zstd = compress_zstd(&[], 3).unwrap();
        assert_eq!(zstd.raw_size, 0);
        assert_eq!(zstd.ratio, 1.0);
        assert_eq!(decompress_zstd(&zstd.data).unwrap(), Vec::<u8>::new());
    }

    #[test]
    fn invalid_payloads_return_errors() {
        let invalid = [0xff, 0x00, 0xab, 0xcd, 0x12];
        assert!(decompress_brotli(&invalid).is_err());
        assert!(decompress_zstd(&invalid).is_err());
    }

    #[test]
    fn bounded_zstd_rejects_output_expansion_past_limit() {
        let data = vec![0u8; 64 * 1024];
        let compressed = compress_zstd(&data, 3).unwrap();
        let error = decompress_zstd_bounded(&compressed.data, data.len() - 1).unwrap_err();
        assert!(error.to_string().contains("exceeds limit"));
        assert_eq!(
            decompress_zstd_bounded(&compressed.data, data.len()).unwrap(),
            data
        );
    }

    #[test]
    fn brotli_level_is_clamped_to_supported_range() {
        let data = b"repeat-repeat-repeat-repeat-repeat";
        let high_level = compress_brotli(data, 99).unwrap();
        let max_level = compress_brotli(data, 11).unwrap();

        assert_eq!(high_level.algorithm, "brotli");
        assert_eq!(decompress_brotli(&high_level.data).unwrap(), data);
        assert_eq!(decompress_brotli(&max_level.data).unwrap(), data);
    }

    #[test]
    fn compress_best_output_is_self_describing_enough_to_decompress() {
        let data = vec![42u8; 4096];
        let result = compress_best(&data).unwrap();
        let decoded = match result.algorithm.as_str() {
            "brotli" => decompress_brotli(&result.data).unwrap(),
            "zstd" => decompress_zstd(&result.data).unwrap(),
            other => panic!("unexpected compression algorithm: {other}"),
        };

        assert_eq!(decoded, data);
    }
}
