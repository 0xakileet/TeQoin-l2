import rpcService from '../services/rpc.service';
import { TransactionProcessor } from './transaction-processor';
import logger from '../utils/logger';
import config from '../config';
import { getLastIndexedBlock, setLastIndexedBlock, setIndexerStatus } from '../database/queries/state';
import { RetentionManager } from './retention-manager';
import { getStorageDecision } from './storage-guard';

export class BlockListener {
  private isRunning: boolean = false;
  private processor: TransactionProcessor;
  private pollInterval: NodeJS.Timeout | null = null;
  private syncPromise: Promise<void> | null = null;
  private pendingSyncTarget: bigint | null = null;
  private retentionManager = new RetentionManager();
  private storagePaused: boolean = false;

  constructor() {
    this.processor = new TransactionProcessor();
  }

  async start(): Promise<void> {
    if (this.isRunning) {
      logger.warn('Block listener already running');
      return;
    }

    logger.info('Starting block listener...');

    try {
      // Connect WebSocket for real-time block notifications
      await rpcService.connectWebSocket();

      // Get last indexed block from database
      const lastIndexed = await getLastIndexedBlock();
      const currentBlock = await rpcService.getCurrentBlockNumber();

      logger.info('Block listener initialized', {
        lastIndexed: lastIndexed.toString(),
        currentBlock: currentBlock.toString(),
        blocksToSync: (currentBlock - lastIndexed).toString(),
      });

      // Set status to running
      await setIndexerStatus('running');
      this.isRunning = true;

      // Sync historical blocks first
      if (lastIndexed < currentBlock) {
        await this.requestSync(lastIndexed + 1n, currentBlock, 'startup');
      }

      // Listen for new blocks
      this.listenForNewBlocks();

      // Fallback polling (in case WebSocket fails)
      this.startPolling();

      logger.info('Block listener started successfully');

    } catch (error: any) {
      logger.error('Failed to start block listener', { error: error.message });
      await setIndexerStatus('error');
      throw error;
    }
  }

  private async syncHistoricalBlocks(fromBlock: bigint, toBlock: bigint): Promise<void> {
    logger.info('Syncing historical blocks', {
      from: fromBlock.toString(),
      to: toBlock.toString(),
      total: (toBlock - fromBlock + 1n).toString(),
    });

    const batchSize = BigInt(config.indexer.batchSize);
    let currentBlock = fromBlock;

    while (currentBlock <= toBlock && this.isRunning) {
      const endBlock = currentBlock + batchSize - 1n > toBlock
        ? toBlock
        : currentBlock + batchSize - 1n;

      try {
        await this.processBatch(currentBlock, endBlock);
        currentBlock = endBlock + 1n;

        // Log progress
        const progress = Number(((currentBlock - fromBlock) * 100n) / (toBlock - fromBlock + 1n));
        logger.info(`Sync progress: ${progress.toFixed(1)}%`, {
          current: currentBlock.toString(),
          target: toBlock.toString(),
        });

      } catch (error: any) {
        logger.error('Error syncing batch', {
          from: currentBlock.toString(),
          to: endBlock.toString(),
          error: error.message,
        });

        // Retry after delay
        await new Promise(resolve => setTimeout(resolve, 5000));
      }
    }

    logger.info('Historical sync complete');
  }

  private async requestSync(fromBlock: bigint, toBlock: bigint, source: 'startup' | 'websocket' | 'polling'): Promise<void> {
    if (!this.isRunning || toBlock < fromBlock) {
      return;
    }

    if (this.syncPromise) {
      if (this.pendingSyncTarget === null || toBlock > this.pendingSyncTarget) {
        this.pendingSyncTarget = toBlock;
      }

      logger.debug('Sync already in progress, queued latest target', {
        source,
        from: fromBlock.toString(),
        to: toBlock.toString(),
        queuedTarget: this.pendingSyncTarget.toString(),
      });
      return;
    }

    this.syncPromise = (async () => {
      let nextFrom = fromBlock;
      let nextTo = toBlock;

      while (this.isRunning) {
        await this.syncHistoricalBlocks(nextFrom, nextTo);

        const queuedTarget = this.pendingSyncTarget;
        this.pendingSyncTarget = null;

        if (queuedTarget === null) {
          break;
        }

        const lastIndexed = await getLastIndexedBlock();
        if (queuedTarget <= lastIndexed) {
          continue;
        }

        nextFrom = lastIndexed + 1n;
        nextTo = queuedTarget;

        logger.info('Continuing queued sync range', {
          from: nextFrom.toString(),
          to: nextTo.toString(),
        });
      }
    })();

    try {
      await this.syncPromise;
    } finally {
      this.syncPromise = null;
    }
  }

  private async processBatch(fromBlock: bigint, toBlock: bigint): Promise<void> {
    for (let blockNum = fromBlock; blockNum <= toBlock; blockNum++) {
      if (!this.isRunning) break;

      if (!(await this.waitForStorageCapacity())) break;

      try {
        await this.processor.processBlock(blockNum);
        await setLastIndexedBlock(blockNum);
        this.retentionManager.schedule(blockNum);
      } catch (error: any) {
        logger.error('Failed to process block', {
          blockNumber: blockNum.toString(),
          error: error.message,
        });
        throw error;
      }
    }
  }

  private listenForNewBlocks(): void {
    rpcService.onBlock(async (blockNumber: bigint) => {
      if (!this.isRunning) return;

      try {
        const lastIndexed = await getLastIndexedBlock();

        if (this.syncPromise) {
          if (this.pendingSyncTarget === null || blockNumber > this.pendingSyncTarget) {
            this.pendingSyncTarget = blockNumber;
          }

          logger.debug('Queued websocket block while sync is active', {
            blockNumber: blockNumber.toString(),
            queuedTarget: this.pendingSyncTarget.toString(),
          });
          return;
        }

        // Process this block if it's next in sequence
        if (blockNumber === lastIndexed + 1n) {
          if (!(await this.checkStorageCapacity())) return;

          await this.processor.processBlock(blockNumber);
          await setLastIndexedBlock(blockNumber);
          this.retentionManager.schedule(blockNumber);

          logger.info('New block indexed', {
            blockNumber: blockNumber.toString(),
          });
        } else if (blockNumber > lastIndexed + 1n) {
          // Missed blocks - sync them
          logger.warn('Missed blocks detected, syncing', {
            lastIndexed: lastIndexed.toString(),
            newBlock: blockNumber.toString(),
          });
          await this.requestSync(lastIndexed + 1n, blockNumber, 'websocket');
        }
      } catch (error: any) {
        logger.error('Error processing new block', {
          blockNumber: blockNumber.toString(),
          error: error.message,
        });
      }
    });
  }

  private startPolling(): void {
    this.pollInterval = setInterval(async () => {
      if (!this.isRunning) return;

      try {
        const currentBlock = await rpcService.getCurrentBlockNumber();
        const lastIndexed = await getLastIndexedBlock();

        // Check if we're behind
        if (currentBlock > lastIndexed) {
          logger.debug('Polling detected new blocks', {
            lastIndexed: lastIndexed.toString(),
            current: currentBlock.toString(),
          });

          // Process missing blocks
          await this.requestSync(lastIndexed + 1n, currentBlock, 'polling');
        }
      } catch (error: any) {
        logger.error('Polling error', { error: error.message });
      }
    }, config.indexer.pollInterval);
  }

  async stop(): Promise<void> {
    logger.info('Stopping block listener...');

    this.isRunning = false;

    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }

    await this.retentionManager.stop();
    await rpcService.close();
    await setIndexerStatus('stopped');

    logger.info('Block listener stopped');
  }

  isActive(): boolean {
    return this.isRunning;
  }

  private async checkStorageCapacity(): Promise<boolean> {
    if (
      config.indexer.storageMaxUsedPercent <= 0 &&
      config.indexer.storageMinFreeBytes <= 0
    ) {
      return true;
    }

    try {
      const decision = getStorageDecision();
      if (decision.healthy) {
        if (this.storagePaused) {
          this.storagePaused = false;
          await setIndexerStatus('running');
          logger.info('Storage guard cleared; Sepolia ingestion resumed', {
            usedPercent: decision.usedPercent.toFixed(2),
          });
        }
        return true;
      }

      if (!this.storagePaused) {
        this.storagePaused = true;
        await setIndexerStatus('paused');
        logger.error('Storage guard paused Sepolia ingestion', {
          path: config.indexer.storagePath,
          usedPercent: decision.usedPercent.toFixed(2),
          reason: decision.reason,
        });
      }
      return false;
    } catch (error: any) {
      if (!this.storagePaused) {
        this.storagePaused = true;
        await setIndexerStatus('paused');
        logger.error('Storage guard failed closed', {
          path: config.indexer.storagePath,
          error: error.message,
        });
      }
      return false;
    }
  }

  private async waitForStorageCapacity(): Promise<boolean> {
    while (this.isRunning) {
      if (await this.checkStorageCapacity()) return true;
      await new Promise(resolve => setTimeout(resolve, config.indexer.storageRetryInterval));
    }
    return false;
  }
}
