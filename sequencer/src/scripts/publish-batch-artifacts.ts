import * as dotenv from 'dotenv';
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

async function main(): Promise<void> {
  const pool = new Pool({ connectionString: requireEnv('DATABASE_URL'), max: 4, connectionTimeoutMillis: 10_000 });
  const store = new BatchArtifactStore();
  const limit = Math.max(1, Number(arg('--limit', '10')));
  const batch = arg('--batch', '');

  try {
    const rows = batch
      ? (await pool.query(`SELECT b.*, a.* FROM batch_artifacts a JOIN batches b ON b.batch_number = a.batch_number WHERE a.batch_number = $1`, [batch])).rows
      : (await pool.query(`SELECT b.*, a.* FROM batch_artifacts a JOIN batches b ON b.batch_number = a.batch_number ORDER BY a.batch_number DESC LIMIT $1`, [limit])).rows;

    const published = [];
    for (const row of rows) {
      const batchNumber = BigInt(row.batch_number);
      const manifest = await store.publish({
        batchNumber,
        l2StartBlock: BigInt(row.l2_start_block),
        l2EndBlock: BigInt(row.l2_end_block),
        l1TxHash: row.l1_tx_hash || null,
        chainId: Number(requireEnv('L1_CHAIN_ID')),
        diamondAddress: requireEnv('L1_DIAMOND_ADDRESS'),
        wireHash: row.wire_hash,
        wireSize: Number(row.wire_size),
        rawData: row.raw_data,
        compressionAlgorithm: row.compression_algorithm,
        compressedData: row.compressed_data,
        compressedSize: row.compressed_size === null ? null : Number(row.compressed_size),
        compressionRatio: row.compression_ratio === null ? null : Number(row.compression_ratio),
      });
      published.push({ batchNumber: batchNumber.toString(), manifestHash: manifest.manifestHash, signer: manifest.signer });
    }
    console.log(JSON.stringify({ published }, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
