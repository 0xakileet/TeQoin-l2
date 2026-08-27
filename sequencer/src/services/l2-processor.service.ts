import { ethers } from 'ethers';
import { Config } from '../types';
import { logger, logService, logDeposit } from '../utils/logger';
import { getPendingDeposits, markDepositProcessed } from '../database/models';
import { retryWithDefaults } from '../utils/retry';

// ═══════════════════════════════════════════════════════
// L2 PROCESSOR SERVICE
// Purpose: Process pending deposits on L2
// ═══════════════════════════════════════════════════════

export class L2ProcessorService {
  private static readonly NORMAL_POLL_MS = 10_000;
  private static readonly BACKLOG_POLL_MS = 1_000;
  private static readonly FETCH_MULTIPLIER = 4;
  private provider: ethers.JsonRpcProvider | null = null;
  private wallet: ethers.Signer | null = null;
  private contract: ethers.Contract | null = null;
  private isRunning: boolean = false;
  private intervalId: NodeJS.Timeout | null = null;
  private catchUpTimer: NodeJS.Timeout | null = null;
  private isProcessingLoop: boolean = false;
  private inFlightDeposits: Set<string> = new Set();
  
  constructor(private config: Config) {}
  
  /**
   * Start processing deposits
   */
  async start(): Promise<void> {
    logService('L2-PROCESSOR', 'Starting...');
    
    try {
      // Connect to L2
      this.provider = new ethers.JsonRpcProvider(this.config.l2.rpcUrl);
      
      // Create wallet
      this.wallet = new ethers.NonceManager(
        new ethers.Wallet(
          this.config.sequencer.privateKey,
          this.provider
        )
      );
      
      // Create L2Bridge contract instance
      this.contract = new ethers.Contract(
        this.config.l2.contracts.bridge,
        L2_BRIDGE_ABI,
        this.wallet
      );
      
      this.isRunning = true;
      
      // Start processing loop (every 10 seconds)
      this.intervalId = setInterval(() => {
        this.processDeposits().catch((error) => {
          logger.error('Error in deposit processing loop', { error });
        });
      }, L2ProcessorService.NORMAL_POLL_MS);
      
      logService('L2-PROCESSOR', 'Started successfully', {
        bridgeAddress: this.config.l2.contracts.bridge,
        sequencer: this.config.sequencer.address,
      });
      
      // Process immediately on start
      await this.processDeposits();
      
    } catch (error) {
      logService('L2-PROCESSOR', 'Failed to start', { error });
      throw error;
    }
  }
  
  /**
   * Process pending deposits
   */
  private async processDeposits(): Promise<void> {
    if (!this.isRunning || this.isProcessingLoop) return;
    
    this.isProcessingLoop = true;
    let shouldContinueCatchUp = false;
    try {
      // Fetch exactly one processing window so the newest lane and the reserved
      // backlog lane both make it into this cycle. This keeps fresh deposits fast
      // while preventing old pending deposits from starving forever.
      const pendingDeposits = await getPendingDeposits(
        this.config.maxConcurrentDeposits,
        this.config.depositBacklogSlots
      );
      
      if (pendingDeposits.length === 0) {
        return;
      }

      const availableDeposits = pendingDeposits
        .filter((deposit) => !this.inFlightDeposits.has(deposit.depositId))
        .slice(0, this.config.maxConcurrentDeposits);

      if (availableDeposits.length === 0) {
        shouldContinueCatchUp = this.inFlightDeposits.size > 0;
        return;
      }
      
      logService('L2-PROCESSOR', `Processing ${availableDeposits.length} deposits`, {
        backlogVisible: pendingDeposits.length,
        backlogSlots: this.config.depositBacklogSlots,
        inFlight: this.inFlightDeposits.size,
      });
      
      await Promise.allSettled(
        availableDeposits.map((deposit) => this.processDeposit(deposit))
      );

      shouldContinueCatchUp =
        pendingDeposits.length >= this.config.maxConcurrentDeposits ||
        this.inFlightDeposits.size > 0;
      
    } catch (error) {
      logger.error('Failed to process deposits', { error });
    } finally {
      this.isProcessingLoop = false;
      if (shouldContinueCatchUp) {
        this.scheduleCatchUp();
      }
    }
  }
  
  /**
   * Process single deposit
   */
  private async processDeposit(deposit: any): Promise<void> {
    this.inFlightDeposits.add(deposit.depositId);
    try {
      if (await this.isDepositProcessedOnChain(deposit.depositId)) {
        await markDepositProcessed(deposit.depositId);
        logDeposit(deposit.depositId, 'Already processed on-chain, synced database state');
        return;
      }

      logDeposit(deposit.depositId, 'Processing on L2', {
        recipient: deposit.recipient,
        amount: deposit.amount,
      });
      
      // Call L2Bridge.processDeposit()
      const tx = await retryWithDefaults(async () => {
        return await this.contract!.processDeposit(
          deposit.tokenAddress,
          deposit.recipient,
          deposit.amount,
          deposit.depositId,
          {
            gasLimit: 200000,
          }
        );
      });
      
      logDeposit(deposit.depositId, 'Transaction sent', { hash: tx.hash });
      
      // Wait for confirmation
      const receipt = await tx.wait(1);
      
      if (receipt.status === 1) {
        // Mark as processed in database
        await markDepositProcessed(deposit.depositId, tx.hash);
        
        logDeposit(deposit.depositId, 'Processed successfully', {
          l2TxHash: tx.hash,
          gasUsed: receipt.gasUsed.toString(),
        });
      } else {
        logger.error('Deposit transaction failed', {
          depositId: deposit.depositId,
          txHash: tx.hash,
        });
      }
      
    } catch (error: any) {
      const message = error?.message || String(error);
      if (await this.isDepositProcessedOnChain(deposit.depositId)) {
        await markDepositProcessed(deposit.depositId);
        logDeposit(deposit.depositId, 'Detected processed deposit on-chain after retry/revert, synced database state');
        return;
      }

      logger.error('Failed to process deposit', {
        depositId: deposit.depositId,
        error: message,
      });
    } finally {
      this.inFlightDeposits.delete(deposit.depositId);
    }
  }

  private async isDepositProcessedOnChain(depositId: string): Promise<boolean> {
    try {
      return await this.contract!.isDepositProcessed(depositId);
    } catch (error) {
      logger.warn('Failed to check deposit processed state on-chain', {
        depositId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }
  
  /**
   * Stop processing
   */
  async stop(): Promise<void> {
    logService('L2-PROCESSOR', 'Stopping...');
    
    this.isRunning = false;
    
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }

    if (this.catchUpTimer) {
      clearTimeout(this.catchUpTimer);
      this.catchUpTimer = null;
    }
    
    logService('L2-PROCESSOR', 'Stopped');
  }
  
  /**
   * Check if service is running
   */
  isActive(): boolean {
    return this.isRunning;
  }

  private scheduleCatchUp(): void {
    if (!this.isRunning || this.catchUpTimer) {
      return;
    }

    this.catchUpTimer = setTimeout(() => {
      this.catchUpTimer = null;
      this.processDeposits().catch((error) => {
        logger.error('Error in deposit catch-up loop', { error });
      });
    }, L2ProcessorService.BACKLOG_POLL_MS);
  }
}

// ═══════════════════════════════════════════════════════
// L2 BRIDGE ABI
// ═══════════════════════════════════════════════════════

const L2_BRIDGE_ABI = [
  'function processDeposit(address token, address recipient, uint256 amount, bytes32 depositId) external',
  'function isDepositProcessed(bytes32 depositId) external view returns (bool)',
];

export default L2ProcessorService;
