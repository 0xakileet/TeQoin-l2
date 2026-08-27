import { ethers } from 'ethers';
import { Config } from '../types';
import { logger, logService } from '../utils/logger';
import { getState, saveDeposit, setState } from '../database/models';
import { retryWithDefaults } from '../utils/retry';

// ═══════════════════════════════════════════════════════
// L1 LISTENER SERVICE
// Purpose: Listen to L1 Diamond for deposit events
// ═══════════════════════════════════════════════════════

export class L1ListenerService {
  private static readonly LIVE_POLL_MS = parseInt(process.env.L1_DEPOSIT_LIVE_POLL_MS || '3000');
  private static readonly BACKFILL_INTERVAL_MS = parseInt(process.env.L1_DEPOSIT_BACKFILL_INTERVAL_MS || '30000');
  private static readonly LIVE_LOOKBACK_BLOCKS = parseInt(process.env.L1_DEPOSIT_LIVE_LOOKBACK_BLOCKS || '24');
  private static readonly BACKFILL_STEP_BLOCKS = parseInt(process.env.L1_DEPOSIT_BACKFILL_STEP_BLOCKS || '500');
  private static readonly BACKFILL_BOOTSTRAP_LOOKBACK_BLOCKS = parseInt(
    process.env.L1_DEPOSIT_BACKFILL_BOOTSTRAP_LOOKBACK_BLOCKS || '50000'
  );
  private static readonly LIVE_STATE_KEY = 'l1_deposit_live_block';
  private static readonly BACKFILL_STATE_KEY = 'l1_deposit_backfill_block';

  private provider: ethers.WebSocketProvider | null = null;
  private contract: ethers.Contract | null = null;
  private isRunning: boolean = false;
  private websocket: any = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private backfillTimer: NodeJS.Timeout | null = null;
  private livePollTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts: number = 0;
  private stopped: boolean = false;
  private isBackfilling: boolean = false;
  private isLivePolling: boolean = false;
  
  constructor(private config: Config) {}
  
  /**
   * Start listening to L1 deposits
   */
  async start(): Promise<void> {
    logService('L1-LISTENER', 'Starting...');
    
    try {
      this.stopped = false;
      await this.connect();
      
    } catch (error) {
      logService('L1-LISTENER', 'Failed to start', { error });
      throw error;
    }
  }
  
  /**
   * Handle deposit event from L1
   */
  private async handleDeposit(
    depositId: string,
    token: string,
    from: string,
    to: string,
    amount: bigint,
    nonce: bigint,
    event: ethers.Log | ethers.EventLog,
    mode: 'websocket' | 'live' | 'backfill'
  ): Promise<void> {
    try {
      const blockNumber = Number(event.blockNumber ?? 0);
      const transactionHash = event.transactionHash || '';

      logService('L1-LISTENER', `Detected deposit: ${depositId.slice(0, 10)}...`, {
        mode,
        token,
        from,
        to,
        nonce: nonce.toString(),
        amount: amount.toString(),
        blockNumber,
      });
      
      await saveDeposit({
        depositId,
        tokenAddress: token,
        recipient: to,
        amount: amount.toString(),
        l1BlockNumber: BigInt(blockNumber),
        l1TxHash: transactionHash,
        processed: false,
      });
      
      logService('L1-LISTENER', `Deposit saved: ${depositId.slice(0, 10)}...`, {
        mode,
        blockNumber,
      });
      
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown message';
      logger.error('Failed to handle deposit event', {
        depositId,
        errorMessage,
      });
    }
  }
  
  /**
   * Stop listening
   */
  async stop(): Promise<void> {
    logService('L1-LISTENER', 'Stopping...');
    this.stopped = true;
    this.clearReconnectTimer();
    await this.cleanup();
    logService('L1-LISTENER', 'Stopped');
  }
  
  /**
   * Check if service is running
   */
  isActive(): boolean {
    return this.isRunning;
  }

  /**
   * Capture websocket-level errors so they don't bubble as uncaught exceptions
   */
  private attachWebsocketHandlers(): void {
    const ws = (this.provider as any)?._websocket;
    if (!ws || typeof ws.on !== 'function') {
      return;
    }

    this.websocket = ws;

    ws.on('error', (error: unknown) => {
      logger.error('L1 websocket error', {
        ...(error instanceof Error
          ? { message: error.message, stack: error.stack }
          : { error: String(error) }),
      });
      this.scheduleReconnect('error');
    });

    ws.on('close', (code: number, reason: string) => {
      logger.warn('L1 websocket closed', { code, reason });
      this.isRunning = false;
      this.scheduleReconnect('close');
    });
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;

    this.provider = new ethers.WebSocketProvider(this.config.l1.wsUrl);
    this.attachWebsocketHandlers();

    this.contract = new ethers.Contract(
      this.config.l1.diamondAddress,
      BRIDGE_FACET_ABI,
      this.provider
    );

    // Websocket events are the fastest path. The live HTTP poller below is a
    // safety net for WS misses/reconnects and is intentionally independent from
    // slow historical backfill.
    this.contract.on('Deposited', async (...args: unknown[]) => {
      const payload = args[args.length - 1] as { log?: ethers.EventLog };
      const log = payload?.log;
      if (!log) {
        logger.warn('Received Deposited event without ethers v6 log payload');
        return;
      }

      await this.handleDeposit(
        args[0] as string,
        args[1] as string,
        args[2] as string,
        args[3] as string,
        args[4] as bigint,
        args[5] as bigint,
        log,
        'websocket'
      );
      await this.advanceCursor(L1ListenerService.LIVE_STATE_KEY, log.blockNumber);
    });

    this.isRunning = true;
    this.reconnectAttempts = 0;
    logService('L1-LISTENER', 'Started successfully', {
      diamondAddress: this.config.l1.diamondAddress,
      chainId: this.config.l1.chainId,
      livePollMs: L1ListenerService.LIVE_POLL_MS,
      backfillIntervalMs: L1ListenerService.BACKFILL_INTERVAL_MS,
    });

    this.scheduleLivePoll();
    this.scheduleBackfill();
  }

  private scheduleReconnect(trigger: 'error' | 'close'): void {
    if (this.stopped || this.reconnectTimer) return;

    const attempt = Math.min(this.reconnectAttempts, 6);
    const delayMs = Math.min(30000, 1000 * Math.pow(2, attempt));
    this.reconnectAttempts += 1;

    logService('L1-LISTENER', 'Reconnecting...', { trigger, delayMs, attempt });

    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      await this.cleanup();
      try {
        await this.connect();
      } catch (error) {
        logService('L1-LISTENER', 'Reconnect failed', { error });
        this.scheduleReconnect('error');
      }
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearBackfillTimer(): void {
    if (this.backfillTimer) {
      clearInterval(this.backfillTimer);
      this.backfillTimer = null;
    }
  }

  private clearLivePollTimer(): void {
    if (this.livePollTimer) {
      clearInterval(this.livePollTimer);
      this.livePollTimer = null;
    }
  }

  private async cleanup(): Promise<void> {
    this.clearBackfillTimer();
    this.clearLivePollTimer();

    if (this.contract) {
      this.contract.removeAllListeners();
      this.contract = null;
    }

    if (this.provider) {
      await this.provider.destroy();
      this.provider = null;
    }

    this.websocket = null;
    this.isRunning = false;
  }

  private scheduleLivePoll(): void {
    this.livePollDeposits().catch((error) => {
      logService('L1-LISTENER', 'Live deposit poll failed', { error });
    });

    this.clearLivePollTimer();
    this.livePollTimer = setInterval(() => {
      this.livePollDeposits().catch((error) => {
        logService('L1-LISTENER', 'Live deposit poll failed', { error });
      });
    }, L1ListenerService.LIVE_POLL_MS);
  }

  private scheduleBackfill(): void {
    setTimeout(() => {
      this.backfillDeposits().catch((error) => {
        logService('L1-LISTENER', 'Backfill failed', { error });
      });
    }, 5_000);

    this.clearBackfillTimer();
    this.backfillTimer = setInterval(() => {
      this.backfillDeposits().catch((error) => {
        logService('L1-LISTENER', 'Periodic backfill failed', { error });
      });
    }, L1ListenerService.BACKFILL_INTERVAL_MS);
  }

  private async livePollDeposits(): Promise<void> {
    if (!this.isRunning || this.isLivePolling) return;

    this.isLivePolling = true;
    const httpProvider = new ethers.JsonRpcProvider(this.config.l1.rpcUrl);

    try {
      const httpContract = new ethers.Contract(
        this.config.l1.diamondAddress,
        BRIDGE_FACET_ABI,
        httpProvider
      );

      const latestBlock = await retryWithDefaults(() => httpProvider.getBlockNumber());
      const fallback = Math.max(latestBlock - L1ListenerService.LIVE_LOOKBACK_BLOCKS, 0);
      const cursor = await this.getBlockCursor(L1ListenerService.LIVE_STATE_KEY, fallback);
      const effectiveCursor = Math.max(cursor, fallback);
      const fromBlock = effectiveCursor + 1;

      if (fromBlock > latestBlock) {
        if (cursor < fallback) {
          await this.advanceCursor(L1ListenerService.LIVE_STATE_KEY, fallback);
        }
        return;
      }

      await this.queryAndSaveDeposits(httpContract, fromBlock, latestBlock, 'live');
      await this.advanceCursor(L1ListenerService.LIVE_STATE_KEY, latestBlock);
    } finally {
      this.isLivePolling = false;
      await httpProvider.destroy();
    }
  }

  private async backfillDeposits(): Promise<void> {
    if (!this.provider || this.isBackfilling) return;

    this.isBackfilling = true;
    const httpProvider = new ethers.JsonRpcProvider(this.config.l1.rpcUrl);

    try {
      const httpContract = new ethers.Contract(
        this.config.l1.diamondAddress,
        BRIDGE_FACET_ABI,
        httpProvider
      );

      const latestBlock = await retryWithDefaults(() => httpProvider.getBlockNumber());
      const fallback = Math.max(latestBlock - L1ListenerService.BACKFILL_BOOTSTRAP_LOOKBACK_BLOCKS, 0);
      const cursor = await this.getBlockCursor(L1ListenerService.BACKFILL_STATE_KEY, fallback);
      const fromBlock = cursor + 1;

      if (fromBlock > latestBlock) {
        return;
      }

      const endBlock = Math.min(
        fromBlock + L1ListenerService.BACKFILL_STEP_BLOCKS - 1,
        latestBlock
      );

      logService('L1-LISTENER', 'Backfill chunk starting', {
        fromBlock,
        endBlock,
        latestBlock,
      });

      await this.queryAndSaveDeposits(httpContract, fromBlock, endBlock, 'backfill');
      await this.advanceCursor(L1ListenerService.BACKFILL_STATE_KEY, endBlock);

      logService('L1-LISTENER', 'Backfill chunk complete', { fromBlock, endBlock, latestBlock });
    } finally {
      this.isBackfilling = false;
      await httpProvider.destroy();
    }
  }

  private async queryAndSaveDeposits(
    contract: ethers.Contract,
    fromBlock: number,
    toBlock: number,
    mode: 'live' | 'backfill'
  ): Promise<void> {
    const filter = contract.filters.Deposited();
    const events = await retryWithDefaults(() => contract.queryFilter(filter, fromBlock, toBlock));

    if (events.length > 0) {
      logService('L1-LISTENER', 'Deposit events found', {
        mode,
        fromBlock,
        toBlock,
        count: events.length,
      });
    }

    for (const event of events) {
      const parsed = contract.interface.parseLog(event as ethers.Log);
      if (!parsed) continue;

      const args = parsed.args as unknown as {
        depositId: string;
        token: string;
        from: string;
        to: string;
        amount: bigint;
        nonce: bigint;
      };

      await this.handleDeposit(
        args.depositId,
        args.token,
        args.from,
        args.to,
        args.amount,
        args.nonce,
        event as ethers.EventLog,
        mode
      );
    }
  }

  private async getBlockCursor(key: string, fallback: number): Promise<number> {
    const value = await getState(key);
    if (!value) {
      await setState(key, fallback.toString());
      return fallback;
    }

    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
      await setState(key, fallback.toString());
      return fallback;
    }

    return parsed;
  }

  private async advanceCursor(key: string, blockNumber: number): Promise<void> {
    const value = await getState(key);
    const current = value ? Number(value) : 0;
    if (!Number.isFinite(current) || blockNumber > current) {
      await setState(key, blockNumber.toString());
    }
  }
}

// ═══════════════════════════════════════════════════════
// BRIDGE FACET ABI (Deposited event)
// ═══════════════════════════════════════════════════════

const BRIDGE_FACET_ABI = [
  'event Deposited(bytes32 indexed depositId, address indexed token, address indexed from, address to, uint256 amount, uint256 nonce)',
];

export default L1ListenerService;
