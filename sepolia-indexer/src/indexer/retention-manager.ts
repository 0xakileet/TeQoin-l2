import config from '../config';
import logger from '../utils/logger';
import { pruneRetainedLogs } from '../database/queries/retention';
import { shouldRunRetention } from './retention-policy';

export class RetentionManager {
  private lastRunBlock: bigint | null = null;
  private inFlight: Promise<void> | null = null;

  schedule(headBlock: bigint): void {
    if (config.indexer.logRetentionBlocks <= 0) return;
    if (!shouldRunRetention(headBlock, this.lastRunBlock, config.indexer.retentionRunEveryBlocks)) return;
    if (this.inFlight) return;

    this.lastRunBlock = headBlock;
    this.inFlight = this.run(headBlock).finally(() => {
      this.inFlight = null;
    });
  }

  async stop(): Promise<void> {
    await this.inFlight;
  }

  private async run(headBlock: bigint): Promise<void> {
    try {
      const result = await pruneRetainedLogs(headBlock);
      if (!result) return;

      logger.info('Sepolia log retention completed', {
        headBlock: headBlock.toString(),
        cutoffBlock: result.cutoffBlock.toString(),
        deletedLogs: result.deletedLogs,
        complete: result.complete,
      });
    } catch (error: any) {
      logger.error('Sepolia log retention failed', {
        headBlock: headBlock.toString(),
        error: error.message,
      });
    }
  }
}
