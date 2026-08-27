import { ethers } from 'ethers';
import { Config, Withdrawal } from '../types';
import { getQueuedUnfinalizedWithdrawals, markWithdrawalFinalized } from '../database/models';
import {
  getSharedL1Signer,
  isRecoverableL1NonceError,
  recoverSharedL1SignerNonce,
  runWithL1SendLock,
} from './l1-signer-coordinator.service';
import { logger, logService, logWithdrawal } from '../utils/logger';

const L1_BRIDGE_ABI = [
  'function finalizeWithdrawal(bytes32 withdrawalId) external',
  'function getWithdrawalStatus(bytes32 withdrawalId) external view returns (bool queued, bool finalized, uint256 challengeExpiry, uint256 batchNumber, address token, address recipient, uint256 amount)',
  'event WithdrawalFinalized(bytes32 indexed withdrawalId,address indexed to,uint256 amount)',
];

const DEFAULT_POLL_INTERVAL_MS = parseInt(process.env.WITHDRAWAL_FINALIZER_POLL_MS || '5000');
const DEFAULT_BATCH_SIZE = parseInt(process.env.WITHDRAWAL_FINALIZER_BATCH_SIZE || '25');
const BACKLOG_POLL_INTERVAL_MS = parseInt(process.env.WITHDRAWAL_FINALIZER_BACKLOG_POLL_MS || '1000');
const CHALLENGE_PERIOD_SECONDS = BigInt(process.env.WITHDRAWAL_CHALLENGE_PERIOD_SECONDS || '86400');
const L1_RECEIPT_TIMEOUT_MS = parseInt(process.env.L1_RECEIPT_TIMEOUT_MS || '120000');
const L1_TX_MIN_MAX_FEE_GWEI = process.env.L1_TX_MIN_MAX_FEE_GWEI || process.env.L1_TX_MAX_FEE_GWEI || '30';
const L1_TX_MIN_PRIORITY_FEE_GWEI = process.env.L1_TX_MIN_PRIORITY_FEE_GWEI || process.env.L1_TX_PRIORITY_FEE_GWEI || '1';
const L1_TX_BASE_FEE_MULTIPLIER_BPS = BigInt(process.env.L1_TX_BASE_FEE_MULTIPLIER_BPS || '25000');
const L1_TX_MAX_FEE_CAP_GWEI = process.env.L1_TX_MAX_FEE_CAP_GWEI || '150';
const L1_TX_PRIORITY_FEE_CAP_GWEI = process.env.L1_TX_PRIORITY_FEE_CAP_GWEI || '5';
const FINALIZER_GAS_LIMIT_MULTIPLIER_BPS = BigInt(
  process.env.WITHDRAWAL_FINALIZER_GAS_LIMIT_MULTIPLIER_BPS || '12500'
);
const L1_EVENT_RECONCILE_LOOKBACK_BLOCKS = parseInt(
  process.env.L1_EVENT_RECONCILE_LOOKBACK_BLOCKS || '500000'
);
const L1_EVENT_QUERY_CHUNK_BLOCKS = parseInt(
  process.env.L1_EVENT_QUERY_CHUNK_BLOCKS || '5000'
);
const FINALIZER_CONCURRENCY = Math.max(
  1,
  parseInt(process.env.WITHDRAWAL_FINALIZER_CONCURRENCY || '1', 10)
);

interface L1Finalizer {
  key: string;
  address: string;
  signer: ethers.NonceManager;
  contract: ethers.Contract;
}

export interface WithdrawalFinalizerHealth {
  pollIntervalMs: number;
  challengePeriodSeconds: number;
  lastRunAt: Date | null;
  lastSuccessAt: Date | null;
  lastErrorAt: Date | null;
  lastErrorMessage: string | null;
  inFlightCount: number;
}

export class WithdrawalFinalizerService {
  private provider: ethers.JsonRpcProvider | null = null;
  private contract: ethers.Contract | null = null;
  private finalizers: L1Finalizer[] = [];
  private finalizerIndex = 0;
  private pollInterval: NodeJS.Timeout | null = null;
  private catchUpTimer: NodeJS.Timeout | null = null;
  private isRunning = false;
  private isProcessing = false;
  private inFlight = new Set<string>();
  private lastRunAt: Date | null = null;
  private lastSuccessAt: Date | null = null;
  private lastErrorAt: Date | null = null;
  private lastErrorMessage: string | null = null;

  constructor(private config: Config) {}

  async start(): Promise<void> {
    logService('WITHDRAWAL-FINALIZER', 'Starting...');

    const finalizerKeys = this.getPrivateKeyList(
      'L1_WITHDRAWAL_FINALIZER_PRIVATE_KEYS',
      this.config.sequencer.privateKey
    );

    this.finalizers = [];
    for (const finalizerKey of finalizerKeys) {
      const shared = getSharedL1Signer(this.config.l1.rpcUrl, finalizerKey);
      await recoverSharedL1SignerNonce(shared.key);
      this.provider = shared.provider;
      const contract = new ethers.Contract(
        this.config.l1.diamondAddress,
        L1_BRIDGE_ABI,
        shared.signer
      );
      this.finalizers.push({
        key: shared.key,
        address: await shared.signer.getAddress(),
        signer: shared.signer,
        contract,
      });
    }

    this.contract = this.finalizers[0].contract;

    this.isRunning = true;

    this.scheduleCatchUp();

    this.pollInterval = setInterval(() => {
      this.processEligibleWithdrawals().catch((error) => {
        logger.error('Withdrawal finalizer poll failed', { error: error?.message });
      });
    }, DEFAULT_POLL_INTERVAL_MS);

    logService('WITHDRAWAL-FINALIZER', 'Started successfully', {
      l1Bridge: this.config.l1.diamondAddress,
      relayers: this.finalizers.map((finalizer) => finalizer.address),
      pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      batchSize: DEFAULT_BATCH_SIZE,
      concurrency: FINALIZER_CONCURRENCY,
    });
  }

  async stop(): Promise<void> {
    logService('WITHDRAWAL-FINALIZER', 'Stopping...');
    this.isRunning = false;

    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }

    if (this.catchUpTimer) {
      clearTimeout(this.catchUpTimer);
      this.catchUpTimer = null;
    }

    this.inFlight.clear();
    logService('WITHDRAWAL-FINALIZER', 'Stopped');
  }

  isActive(): boolean {
    return this.isRunning;
  }

  getHealth(): WithdrawalFinalizerHealth {
    return {
      pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      challengePeriodSeconds: Number(CHALLENGE_PERIOD_SECONDS),
      lastRunAt: this.lastRunAt,
      lastSuccessAt: this.lastSuccessAt,
      lastErrorAt: this.lastErrorAt,
      lastErrorMessage: this.lastErrorMessage,
      inFlightCount: this.inFlight.size,
    };
  }

  private async processEligibleWithdrawals(): Promise<void> {
    if (!this.isRunning || this.isProcessing || this.finalizers.length === 0 || !this.contract) {
      return;
    }

    this.isProcessing = true;
    this.lastRunAt = new Date();

    let shouldContinueCatchUp = false;
    try {
      const withdrawals = await getQueuedUnfinalizedWithdrawals(DEFAULT_BATCH_SIZE);

      if (withdrawals.length === 0) {
        return;
      }

      const availableFinalizers = await this.getAvailableFinalizers();
      if (availableFinalizers.length === 0) {
        logger.warn('Delaying withdrawal finalizer pass because all L1 finalizer signers have pending transactions', {
          pendingSigners: this.finalizers.map((finalizer) => finalizer.address),
        });
        return;
      }

      const workerCount = Math.min(FINALIZER_CONCURRENCY, availableFinalizers.length, withdrawals.length);
      let nextIndex = 0;
      let nextFinalizerIndex = 0;

      const worker = async (): Promise<void> => {
        while (this.isRunning) {
          const index = nextIndex++;
          if (index >= withdrawals.length) {
            return;
          }

          const withdrawal = withdrawals[index];
          if (this.inFlight.has(withdrawal.withdrawalId)) {
            continue;
          }

          this.inFlight.add(withdrawal.withdrawalId);

          try {
            const finalizer = availableFinalizers[nextFinalizerIndex % availableFinalizers.length];
            nextFinalizerIndex += 1;
            await this.handleWithdrawal(withdrawal, finalizer);
          } finally {
            this.inFlight.delete(withdrawal.withdrawalId);
          }
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      shouldContinueCatchUp = withdrawals.length >= DEFAULT_BATCH_SIZE;
      this.lastSuccessAt = new Date();
      this.lastErrorAt = null;
      this.lastErrorMessage = null;
    } finally {
      this.isProcessing = false;
      if (shouldContinueCatchUp) {
        this.scheduleCatchUp();
      }
    }
  }

  private getNextFinalizer(): L1Finalizer {
    const finalizer = this.finalizers[this.finalizerIndex % this.finalizers.length];
    this.finalizerIndex += 1;
    return finalizer;
  }

  private async handleWithdrawal(withdrawal: Withdrawal, finalizer: L1Finalizer): Promise<void> {
    try {
      if (!withdrawal.queuedAt) {
        logWithdrawal(withdrawal.withdrawalId, 'Skipped finalization because queued_at is missing');
        return;
      }

      const queuedTimestamp = BigInt(Math.floor(withdrawal.queuedAt.getTime() / 1000));
      const challengePeriodEndsAt = queuedTimestamp + CHALLENGE_PERIOD_SECONDS;
      const now = BigInt(Math.floor(Date.now() / 1000));

      if (now < challengePeriodEndsAt) {
        return;
      }

      const onChainStatus = await finalizer.contract.getWithdrawalStatus(withdrawal.withdrawalId);
      const queued = Boolean(onChainStatus?.queued ?? onChainStatus?.[0]);
      const finalized = Boolean(onChainStatus?.finalized ?? onChainStatus?.[1]);
      const challengeExpiry = BigInt(onChainStatus?.challengeExpiry ?? onChainStatus?.[2] ?? 0);
      const contractNow = BigInt(Math.floor(Date.now() / 1000));

      if (!queued) {
        logWithdrawal(withdrawal.withdrawalId, 'Skipped finalization because withdrawal is not queued on L1');
        return;
      }

      if (finalized) {
        await this.reconcileFinalizedState(withdrawal.withdrawalId);
        logWithdrawal(withdrawal.withdrawalId, 'Already finalized on L1, synced local state');
        return;
      }

      if (challengeExpiry > 0n && contractNow < challengeExpiry) {
        return;
      }

      logWithdrawal(withdrawal.withdrawalId, 'Finalizing on L1', {
        token: withdrawal.tokenAddress,
        recipient: withdrawal.recipient,
        amount: withdrawal.amount,
      });

      if (await this.hasPendingL1SignerTransactions(finalizer, false)) {
        return;
      }

      await finalizer.contract.finalizeWithdrawal.staticCall(withdrawal.withdrawalId);
      const estimatedGas = await finalizer.contract.finalizeWithdrawal.estimateGas(
        withdrawal.withdrawalId
      );
      const gasLimit = (estimatedGas * FINALIZER_GAS_LIMIT_MULTIPLIER_BPS) / 10000n;

      const tx = await runWithL1SendLock(finalizer.key, async () => {
        return await finalizer.contract.finalizeWithdrawal(withdrawal.withdrawalId, {
          gasLimit,
          ...(await this.getL1FeeOverrides()),
        });
      });

      logWithdrawal(withdrawal.withdrawalId, 'Finalization tx sent', {
        txHash: tx.hash,
        gasLimit: gasLimit.toString(),
        estimatedGas: estimatedGas.toString(),
      });

      const receipt = await this.waitForL1Receipt(
        tx.hash,
        `finalize withdrawal ${withdrawal.withdrawalId}`
      );

      if (receipt?.status === 1) {
        await markWithdrawalFinalized(
          withdrawal.withdrawalId,
          receipt.hash,
          await this.getReceiptTimestamp(receipt.blockNumber)
        );
        logWithdrawal(withdrawal.withdrawalId, 'Finalized successfully on L1', {
          txHash: receipt.hash,
          blockNumber: receipt.blockNumber,
        });
        return;
      }

      const reconciled = await this.reconcileFinalizedState(withdrawal.withdrawalId, tx.hash);
      if (reconciled) {
        return;
      }

      if (!receipt) {
        await recoverSharedL1SignerNonce(finalizer.key);
        logWithdrawal(
          withdrawal.withdrawalId,
          'Finalization receipt timed out; will retry/reconcile on next pass',
          { txHash: tx.hash, finalizer: finalizer.address }
        );
        return;
      }

      throw new Error(`Finalize withdrawal transaction failed: ${tx.hash}`);
    } catch (error: any) {
      const message = error?.message || '';

      if (message.includes('Already finalized') || message.includes('Already processed')) {
        await this.reconcileFinalizedState(withdrawal.withdrawalId);
        logWithdrawal(withdrawal.withdrawalId, 'Already finalized on L1, synced local state');
        return;
      }

      if (message.includes('Withdrawal challenged')) {
        logWithdrawal(withdrawal.withdrawalId, 'Skipped finalization because withdrawal is challenged');
        return;
      }

      if (
        message.includes('Challenge period not over')
        || message.includes('ChallengePeriodNotExpired')
        || message.includes('0xfb861a69')
      ) {
        return;
      }

      if (error?.code === 'TIMEOUT' || message.includes('timeout')) {
        const reconciled = await this.reconcileFinalizedState(withdrawal.withdrawalId);
        if (reconciled) {
          return;
        }
      }

      if (isRecoverableL1NonceError(error)) {
        const pendingNonce = await recoverSharedL1SignerNonce(finalizer.key);
        logger.warn('Recovered shared L1 signer nonce after finalization send conflict', {
          withdrawalId: withdrawal.withdrawalId,
          relayer: finalizer.address,
          pendingNonce,
          error: message,
        });
        return;
      }

      this.lastErrorAt = new Date();
      this.lastErrorMessage = message;
      logger.error('Failed to finalize withdrawal', {
        withdrawalId: withdrawal.withdrawalId,
        error: message,
      });
    }
  }

  private async waitForL1Receipt(
    txHash: string,
    label: string
  ): Promise<ethers.TransactionReceipt | null> {
    let receipt: ethers.TransactionReceipt | null;
    try {
      receipt = await this.provider!.waitForTransaction(txHash, 1, L1_RECEIPT_TIMEOUT_MS);
    } catch (error: any) {
      const message = error?.message || String(error);
      if (error?.code === 'TIMEOUT' || message.toLowerCase().includes('timeout')) {
        logger.warn('Timed out waiting for L1 receipt', {
          label,
          txHash,
          timeoutMs: L1_RECEIPT_TIMEOUT_MS,
        });
        return null;
      }
      throw error;
    }

    if (!receipt) {
      logger.warn('Timed out waiting for L1 receipt', {
        label,
        txHash,
        timeoutMs: L1_RECEIPT_TIMEOUT_MS,
      });
    }

    return receipt;
  }

  private async getL1FeeOverrides(): Promise<ethers.TransactionRequest> {
    const provider = this.provider!;
    const feeData = await provider.getFeeData();
    const latestBlock = await provider.getBlock('latest');
    const minMaxFee = ethers.parseUnits(L1_TX_MIN_MAX_FEE_GWEI, 'gwei');
    const minPriorityFee = ethers.parseUnits(L1_TX_MIN_PRIORITY_FEE_GWEI, 'gwei');
    const maxFeeCap = ethers.parseUnits(L1_TX_MAX_FEE_CAP_GWEI, 'gwei');
    const priorityFeeCap = ethers.parseUnits(L1_TX_PRIORITY_FEE_CAP_GWEI, 'gwei');
    const baseFee = latestBlock?.baseFeePerGas ?? feeData.gasPrice ?? 0n;
    const networkPriorityFee = feeData.maxPriorityFeePerGas ?? minPriorityFee;
    const maxPriorityFeePerGas = this.clampWei(
      networkPriorityFee > minPriorityFee ? networkPriorityFee : minPriorityFee,
      minPriorityFee,
      priorityFeeCap
    );
    const networkMaxFee = feeData.maxFeePerGas ?? (baseFee + maxPriorityFeePerGas);
    const dynamicMaxFee = ((baseFee * L1_TX_BASE_FEE_MULTIPLIER_BPS) / 10000n) + maxPriorityFeePerGas;
    const maxFeePerGas = this.clampWei(
      [networkMaxFee, dynamicMaxFee, minMaxFee].reduce((max, value) => value > max ? value : max, 0n),
      minMaxFee,
      maxFeeCap
    );

    if (maxFeePerGas <= baseFee) {
      logger.warn('Calculated L1 maxFeePerGas is not above base fee; using cap', {
        baseFeePerGas: baseFee.toString(),
        calculatedMaxFeePerGas: maxFeePerGas.toString(),
        maxFeeCap: maxFeeCap.toString(),
      });
      return { maxFeePerGas: maxFeeCap, maxPriorityFeePerGas };
    }

    return { maxFeePerGas, maxPriorityFeePerGas };
  }

  private clampWei(value: bigint, min: bigint, max: bigint): bigint {
    if (value < min) return min;
    if (value > max) return max;
    return value;
  }

  private async getAvailableFinalizers(): Promise<L1Finalizer[]> {
    const available: L1Finalizer[] = [];
    for (const finalizer of this.finalizers) {
      if (!(await this.hasPendingL1SignerTransactions(finalizer, false))) {
        available.push(finalizer);
      }
    }
    return available;
  }

  private async hasPendingL1SignerTransactions(
    finalizer: L1Finalizer,
    logPending: boolean = true
  ): Promise<boolean> {
    const [latestNonce, pendingNonce] = await Promise.all([
      this.provider!.getTransactionCount(finalizer.address, 'latest'),
      this.provider!.getTransactionCount(finalizer.address, 'pending'),
    ]);

    if (pendingNonce <= latestNonce) {
      return false;
    }

    if (logPending) {
      logger.warn('Delaying withdrawal finalization while L1 signer has pending transactions', {
        signer: finalizer.address,
        latestNonce,
        pendingNonce,
        pendingCount: pendingNonce - latestNonce,
      });
    }
    return true;
  }

  private async getReceiptTimestamp(blockNumber: number): Promise<Date | undefined> {
    const block = await this.provider!.getBlock(blockNumber);
    if (!block) {
      return undefined;
    }

    return new Date(block.timestamp * 1000);
  }

  private async reconcileFinalizedState(
    withdrawalId: string,
    txHash?: string
  ): Promise<boolean> {
    if (txHash) {
      const receipt = await this.provider!.getTransactionReceipt(txHash);
      if (receipt?.status === 1) {
        await markWithdrawalFinalized(
          withdrawalId,
          txHash,
          await this.getReceiptTimestamp(receipt.blockNumber)
        );
        logWithdrawal(withdrawalId, 'Recovered finalized withdrawal from mined receipt', {
          txHash,
        });
        return true;
      }
    }

    const finalizedEvent = await this.findFinalizedEvent(withdrawalId);
    if (!finalizedEvent) {
      return false;
    }

    await markWithdrawalFinalized(
      withdrawalId,
      finalizedEvent.transactionHash,
      await this.getReceiptTimestamp(finalizedEvent.blockNumber)
    );
    logWithdrawal(withdrawalId, 'Recovered finalized withdrawal from L1 event', {
      txHash: finalizedEvent.transactionHash,
      blockNumber: finalizedEvent.blockNumber,
    });
    return true;
  }

  private async findFinalizedEvent(withdrawalId: string): Promise<ethers.EventLog | null> {
    const latestBlock = await this.provider!.getBlockNumber();
    const fromBlock = Math.max(0, latestBlock - L1_EVENT_RECONCILE_LOOKBACK_BLOCKS);
    const filter = this.contract!.filters.WithdrawalFinalized(withdrawalId);

    // Sepolia RPC can time out on broad eth_getLogs ranges, even with indexed topics.
    // Search backward in bounded chunks so reconciliation is reliable under load.
    for (let toBlock = latestBlock; toBlock >= fromBlock; toBlock -= L1_EVENT_QUERY_CHUNK_BLOCKS) {
      const chunkFrom = Math.max(fromBlock, toBlock - L1_EVENT_QUERY_CHUNK_BLOCKS + 1);
      const logs = await this.contract!.queryFilter(filter, chunkFrom, toBlock);
      if (logs.length > 0) {
        return logs[logs.length - 1] as ethers.EventLog;
      }
    }

    return null;
  }

  private scheduleCatchUp(): void {
    if (!this.isRunning || this.catchUpTimer) {
      return;
    }

    this.catchUpTimer = setTimeout(() => {
      this.catchUpTimer = null;
      this.processEligibleWithdrawals().catch((error) => {
        logger.error('Withdrawal finalizer catch-up failed', { error: error?.message });
      });
    }, BACKLOG_POLL_INTERVAL_MS);
  }

  private getPrivateKeyList(envName: string, fallbackKey: string): string[] {
    const raw = process.env[envName] || fallbackKey;
    const keys = raw
      .split(',')
      .map((key) => key.trim())
      .filter(Boolean);

    if (keys.length === 0) {
      throw new Error(`${envName} must contain at least one private key`);
    }

    return [...new Set(keys)];
  }
}

export default WithdrawalFinalizerService;
