import { ethers } from 'ethers';
import config from '../config';
import { pool, query } from '../database/connection';
import logger from '../utils/logger';

interface BlockRow {
  block_number: string;
}

const BATCH_SIZE = Number.parseInt(process.env.EXTRA_DATA_BACKFILL_BATCH_SIZE || '250', 10);
const CONCURRENCY = Number.parseInt(process.env.EXTRA_DATA_BACKFILL_CONCURRENCY || '8', 10);

async function getMissingTransactionBlocks(limit: number): Promise<bigint[]> {
  const rows = await query<BlockRow>(
    `SELECT DISTINCT block_number
     FROM transactions
     WHERE block_extra_data IS NULL
     ORDER BY block_number ASC
     LIMIT $1`,
    [limit]
  );

  return rows.map((row) => BigInt(row.block_number));
}

async function updateBlockExtraData(
  blockNumber: bigint,
  extraData: string | null,
  baseFeePerGas: bigint | null,
): Promise<void> {
  await query(
    `UPDATE blocks
     SET extra_data = $2, base_fee_per_gas = $3
     WHERE number = $1`,
    [blockNumber.toString(), extraData, baseFeePerGas?.toString() ?? null]
  );

  await query(
    `UPDATE transactions
     SET block_extra_data = $2
     WHERE block_number = $1`,
    [blockNumber.toString(), extraData]
  );
}

async function processChunk(
  provider: ethers.JsonRpcProvider,
  blockNumbers: bigint[]
): Promise<number> {
  let updated = 0;

  for (let i = 0; i < blockNumbers.length; i += CONCURRENCY) {
    const chunk = blockNumbers.slice(i, i + CONCURRENCY);

    await Promise.all(chunk.map(async (blockNumber) => {
      const block = await provider.getBlock(Number(blockNumber));
      if (!block) {
        logger.warn('Block missing during extraData backfill', { blockNumber: blockNumber.toString() });
        return;
      }

      await updateBlockExtraData(blockNumber, block.extraData ?? null, block.baseFeePerGas ?? null);
      updated += 1;
    }));
  }

  return updated;
}

async function main(): Promise<void> {
  const provider = new ethers.JsonRpcProvider(config.l2.rpcUrl);
  let totalUpdated = 0;

  logger.info('Starting block extraData backfill', {
    batchSize: BATCH_SIZE,
    concurrency: CONCURRENCY,
    l2RpcUrl: config.l2.rpcUrl,
  });

  while (true) {
    const blockNumbers = await getMissingTransactionBlocks(BATCH_SIZE);
    if (blockNumbers.length === 0) break;

    const updated = await processChunk(provider, blockNumbers);
    totalUpdated += updated;

    logger.info('Block extraData backfill progress', {
      batchBlocks: blockNumbers.length,
      updated,
      totalUpdated,
      lastBlock: blockNumbers[blockNumbers.length - 1]?.toString(),
    });
  }

  logger.info('Block extraData backfill complete', { totalUpdated });
}

main()
  .catch((error) => {
    logger.error('Block extraData backfill failed', { error: error?.message || String(error) });
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
