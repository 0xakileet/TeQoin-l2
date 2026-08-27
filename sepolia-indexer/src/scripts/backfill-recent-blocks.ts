import * as dotenv from 'dotenv';
dotenv.config();
import { ethers } from 'ethers';
import config from '../config';
import { TransactionProcessor } from '../indexer/transaction-processor';
import { setState } from '../database/queries/state';
import logger from '../utils/logger';
import { pool } from '../database/connection';

const DEFAULT_BLOCKS = 1000n;
const DEFAULT_CHUNK = 25n;

async function main(): Promise<void> {
  const provider = new ethers.JsonRpcProvider(config.l2.rpcUrl);
  const processor = new TransactionProcessor();
  const head = BigInt(await provider.getBlockNumber());

  const blocksArg = process.env.BACKFILL_BLOCKS || process.argv[2] || DEFAULT_BLOCKS.toString();
  const chunkArg = process.env.BACKFILL_CHUNK_SIZE || process.argv[3] || DEFAULT_CHUNK.toString();
  const blocks = BigInt(blocksArg);
  const chunkSize = BigInt(chunkArg);
  const from = head > blocks ? head - blocks + 1n : 0n;

  logger.info('Starting safe recent Sepolia backfill', {
    rpcUrl: config.l2.rpcUrl,
    from: from.toString(),
    to: head.toString(),
    blocks: (head - from + 1n).toString(),
    chunkSize: chunkSize.toString(),
  });

  let processed = 0n;
  for (let block = from; block <= head; block++) {
    await processor.processBlock(block);
    processed++;

    if (processed % chunkSize === 0n || block === head) {
      await setState('sepolia_recent_backfill_last_block', block.toString());
      await setState('sepolia_recent_backfill_head', head.toString());
      logger.info('Safe recent Sepolia backfill progress', {
        current: block.toString(),
        target: head.toString(),
        processed: processed.toString(),
      });
    }
  }

  await setState('sepolia_recent_backfill_completed_at', new Date().toISOString());
  logger.info('Safe recent Sepolia backfill complete', {
    from: from.toString(),
    to: head.toString(),
    processed: processed.toString(),
  });
}

main()
  .catch((error) => {
    logger.error('Safe recent Sepolia backfill failed', { error: error?.message || String(error) });
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
