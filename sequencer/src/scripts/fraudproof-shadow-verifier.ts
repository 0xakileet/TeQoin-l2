import * as dotenv from 'dotenv';
import { ethers } from 'ethers';
import { Pool } from 'pg';
import { BatchArtifactStore } from '../services/batch-artifact-store.service';

dotenv.config();

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function arg(name: string, fallback: string): string {
  const prefix = `${name}=`;
  return process.argv.slice(2).find((entry) => entry.startsWith(prefix))?.slice(prefix.length) || fallback;
}

const SEQUENCER_FACET_ABI = [
  'function getLatestBatchNumber() external view returns (uint256)',
  'function getStateCommitment(uint256 batchNumber) external view returns (uint256 l2StartBlock, uint256 l2EndBlock, bytes32 preStateRoot, bytes32 postStateRoot, bytes32 transactionsRoot, bytes32 withdrawalsRoot, uint256 timestamp, address sequencer, bool exists)',
];

type VerifyResult = {
  batchNumber: string;
  ok: boolean;
  errors: string[];
  decoded?: Record<string, unknown>;
  artifact?: Record<string, unknown>;
  onChain?: Record<string, unknown>;
};

async function main(): Promise<void> {
  const nativePath = process.env.TEQOIN_CORE_NATIVE_PATH || '/data/TeQoin/teqoin-core';
  const core = require(nativePath);
  const pool = new Pool({ connectionString: requireEnv('DATABASE_URL'), max: 4, connectionTimeoutMillis: 10_000 });
  const provider = new ethers.JsonRpcProvider(requireEnv('L1_RPC_URL'));
  const artifactStore = new BatchArtifactStore();
  const sequencerFacet = new ethers.Contract(requireEnv('L1_DIAMOND_ADDRESS'), SEQUENCER_FACET_ABI, provider);
  const limit = Math.max(1, Number(arg('--limit', '5')));
  const requestedBatch = arg('--batch', '');

  try {
    const latest = await sequencerFacet.getLatestBatchNumber() as bigint;
    const rows = requestedBatch
      ? (await pool.query('SELECT * FROM batch_artifacts WHERE batch_number = $1', [requestedBatch])).rows
      : (await pool.query(
          `SELECT * FROM batch_artifacts
           WHERE batch_number <= $1
           ORDER BY batch_number DESC
           LIMIT $2`,
          [latest.toString(), limit]
        )).rows;

    const results: VerifyResult[] = [];
    for (const row of rows) {
      const batchNumber = BigInt(row.batch_number);
      const errors: string[] = [];
      const objectStore = await artifactStore.verify(batchNumber);
      if (!objectStore.ok) errors.push(...objectStore.errors.map((e) => `object store: ${e}`));
      const validation = core.validateBatch(row.raw_data);
      if (!validation.valid) errors.push(...validation.errors.map((e: string) => `codec validation: ${e}`));

      const decoded = core.decodeBatchSummary(row.raw_data);
      if (decoded.hash.toLowerCase() !== String(row.wire_hash).toLowerCase()) {
        errors.push(`artifact wire hash mismatch decoded=${decoded.hash} db=${row.wire_hash}`);
      }
      if (decoded.size !== Number(row.wire_size)) {
        errors.push(`artifact wire size mismatch decoded=${decoded.size} db=${row.wire_size}`);
      }
      if (decoded.batchNumber !== Number(batchNumber)) {
        errors.push(`decoded batch number mismatch decoded=${decoded.batchNumber} db=${batchNumber.toString()}`);
      }

      if (row.compressed_data && row.compression_algorithm) {
        const decompressed = row.compression_algorithm === 'zstd'
          ? core.decompressZstd(row.compressed_data)
          : row.compression_algorithm === 'brotli'
            ? core.decompressBrotli(row.compressed_data)
            : null;
        if (!decompressed) {
          errors.push(`unsupported compression algorithm ${row.compression_algorithm}`);
        } else if (!Buffer.from(decompressed).equals(Buffer.from(row.raw_data))) {
          errors.push('compressed artifact does not decompress back to raw artifact');
        }
      }

      const commitment = await sequencerFacet.getStateCommitment(batchNumber) as [bigint, bigint, string, string, string, string, bigint, string, boolean];
      const onChain = {
        l2StartBlock: commitment[0].toString(),
        l2EndBlock: commitment[1].toString(),
        preStateRoot: commitment[2].toLowerCase(),
        postStateRoot: commitment[3].toLowerCase(),
        transactionsRoot: commitment[4].toLowerCase(),
        withdrawalsRoot: commitment[5].toLowerCase(),
        timestamp: commitment[6].toString(),
        sequencer: commitment[7],
        exists: commitment[8],
      };

      if (!onChain.exists) errors.push('L1 commitment does not exist');
      if (decoded.l2StartBlock !== Number(commitment[0])) errors.push('decoded start block mismatches L1 commitment');
      if (decoded.l2EndBlock !== Number(commitment[1])) errors.push('decoded end block mismatches L1 commitment');
      if (decoded.preStateRoot.toLowerCase() !== onChain.preStateRoot) errors.push('decoded preStateRoot mismatches L1 commitment');
      if (decoded.postStateRoot.toLowerCase() !== onChain.postStateRoot) errors.push('decoded postStateRoot mismatches L1 commitment');
      if (decoded.transactionsRoot.toLowerCase() !== onChain.transactionsRoot) errors.push('decoded transactionsRoot mismatches L1 commitment');
      if (decoded.withdrawalsRoot.toLowerCase() !== onChain.withdrawalsRoot) errors.push('decoded withdrawalsRoot mismatches L1 commitment');

      results.push({
        batchNumber: batchNumber.toString(),
        ok: errors.length === 0,
        errors,
        decoded,
        artifact: {
          objectStoreOk: objectStore.ok,
          remoteChecked: objectStore.remoteChecked,
          manifestHash: objectStore.manifest?.manifestHash || null,
          artifactSigner: objectStore.manifest?.signer || null,
          wireHash: row.wire_hash,
          wireSize: Number(row.wire_size),
          codecVersion: row.codec_version,
          codecSource: row.codec_source,
          compressionAlgorithm: row.compression_algorithm,
          compressedSize: row.compressed_size === null ? null : Number(row.compressed_size),
          compressionRatio: row.compression_ratio,
        },
        onChain,
      });
    }

    const report = {
      ok: results.every((result) => result.ok),
      checkedAt: new Date().toISOString(),
      latestL1Batch: latest.toString(),
      checkedArtifacts: results.length,
      failures: results.filter((result) => !result.ok).length,
      results,
      note: 'Shadow verifier decodes persisted artifact, validates codec, verifies compression roundtrip, and compares decoded header roots to L1. It does not yet replay EVM execution.',
    };
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok && process.argv.includes('--fail-on-error')) process.exitCode = 2;
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
