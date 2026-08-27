import rpcService from '../services/rpc.service';
import { insertBlock } from '../database/queries/blocks';
import { insertTransactions } from '../database/queries/transactions';
import { insertLogs } from '../database/queries/logs';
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
      
      // Exact hot stats are updated inside insertBlock using the canonical block
      // transaction_count delta, so reprocessing an existing block cannot inflate totals.
      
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
