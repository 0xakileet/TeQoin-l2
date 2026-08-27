import rpcService from '../services/rpc.service';
import { insertBlock } from '../database/queries/blocks';
import { insertTransactions } from '../database/queries/transactions';
import { insertLogs } from '../database/queries/logs';
import { recordBlockActivity } from '../database/queries/stats';
import { calculateBlockActivity } from './block-activity';
import logger from '../utils/logger';

export class TransactionProcessor {
  async processBlock(blockNumber: bigint): Promise<void> {
    try {
      const { block, transactions, logs } = await rpcService.getBlockProcessingData(blockNumber);
      if (!block) {
        logger.warn('Block not found', { blockNumber: blockNumber.toString() });
        return;
      }

      // Insert block
      await insertBlock(block);

      // Bulk-insert transactions and logs to reduce per-block write overhead.
      await insertTransactions(transactions);
      await insertLogs(logs);

      // Persist idempotent O(1) dashboard statistics. Reprocessing the same
      // block replaces its contribution instead of incrementing twice.
      await recordBlockActivity(
        block.number,
        block.hash,
        calculateBlockActivity(transactions, logs)
      );

      logger.debug('Block processed', {
        blockNumber: blockNumber.toString(),
        transactions: transactions.length,
        logs: logs.length,
      });

    } catch (error: any) {
      logger.error('Failed to process block', {
        blockNumber: blockNumber.toString(),
        error: error.message,
        stack: error.stack,
      });
      throw error;
    }
  }
}
