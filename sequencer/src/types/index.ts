// ═══════════════════════════════════════════════════════
// TYPE DEFINITIONS
// ═══════════════════════════════════════════════════════

export interface Config {
  // L1 Configuration
  l1: {
    rpcUrl: string;
    wsUrl: string;
    chainId: number;
    diamondAddress: string;
  };

  // L2 Configuration
  l2: {
    rpcUrl: string;
    wsUrl: string;
    chainId: number;
    engineUrl: string;        // NEW: Engine API endpoint
    jwtSecretPath: string;
    contracts: {
      teqToken: string;
      bridge: string;
      staking: string;
      l1GasPriceOracle?: string;
    };
  };

  // Sequencer
  sequencer: {
    address: string;
    privateKey: string;
    withdrawalQuarantineSenders: string[];
  };

  // Batch
  batch: {
    size: number;
    interval: number;
    gasLimit: number;
  };

  // Database
  database: {
    url: string;
  };

  // Logging
  logging: {
    level: string;
    file: string;
  };

  // Health Check
  healthCheck: {
    port: number;
  };

  // Advanced
  retry: {
    attempts: number;
    delay: number;
  };
  maxConcurrentDeposits: number;
  depositBacklogSlots: number;

  // Deterministic post-fork L1-origin transaction derivation. `legacy-eoa`
  // preserves the existing testnet path until the coordinated hard fork.
  l1Origin: {
    mode: 'legacy-eoa' | 'shadow' | 'engine';
    activationL2Block: bigint;
    scanStartL1Block: bigint;
    anchorL1BlockHash: string;
    settlementAddress: string;
    l2BridgeAddress: string;
    forcedQueueStart: bigint;
    maxScanBlocks: number;
    maxBlockGasLimit: bigint;
    maxTransactionsPerBlock: number;
    pollIntervalMs: number;
    nativeCorePath: string;
    traceRpcUrl: string;
    finalityMode?: 'rpc-label' | 'helios';
    heliosRpcUrl?: string;
    finalityMaxAgeSeconds?: number;
  };

  // Fresh post-fork settlement epoch. `legacy` is the fail-safe default and
  // leaves the currently deployed testnet submission path untouched.
  settlement: {
    mode: 'legacy' | 'candidate-v5-shadow' | 'candidate-v5-blob';
    epochId: string;
    activationL2Block: bigint;
    systemConfigAddress?: string;
    l2MessagePasserAddress?: string;
    nativeCorePath: string;
    checkpointManifestPath?: string;
    checkpointManifestHash?: string;
    confirmations: number;
    pollIntervalMs: number;
    receiptTimeoutMs: number;
    pendingTimeoutMs: number;
    gasSafetyBps: number;
    maxAttempts: number;
  };
}

// ───────────────────────────────────────────────────────
// DEPOSIT TYPES
// ───────────────────────────────────────────────────────

export interface Deposit {
  id?: number;
  depositId: string;
  tokenAddress: string;
  recipient: string;
  amount: string;
  l1BlockNumber: bigint;
  l1TxHash: string;
  processed: boolean;
  l2TxHash?: string;
  createdAt?: Date;
  processedAt?: Date;
}

export interface DepositEvent {
  depositId: string;
  token: string;
  recipient: string;
  amount: bigint;
  blockNumber: bigint;
  transactionHash: string;
}

// ───────────────────────────────────────────────────────
// WITHDRAWAL TYPES
// ───────────────────────────────────────────────────────

export interface Withdrawal {
  id?: number;
  withdrawalId: string;
  tokenAddress: string;
  sender: string;
  recipient: string;
  amount: string;
  l2BlockNumber: bigint;
  l2TxHash: string;
  queued: boolean;
  finalized: boolean;
  quarantined?: boolean;
  quarantineReason?: string | null;
  l1TxHash?: string;
  finalizationTxHash?: string;
  createdAt?: Date;
  queuedAt?: Date;
  finalizedAt?: Date;
  quarantinedAt?: Date;
}

export interface WithdrawalEvent {
  withdrawalId: string;
  token: string;
  from: string;
  to: string;
  amount: bigint;
  nonce: bigint;
  blockNumber: bigint;
  transactionHash: string;
}

// ───────────────────────────────────────────────────────
// BATCH TYPES
// ───────────────────────────────────────────────────────

export interface Batch {
  id?: number;
  batchNumber: bigint;
  l2StartBlock: bigint;
  l2EndBlock: bigint;
  stateRoot: string;
  preStateRoot?: string;
  postStateRoot?: string;
  transactionsRoot: string;
  withdrawalsRoot?: string;
  wireHash?: string;
  wireSize?: number;
  l1TxHash?: string;
  submitted: boolean;
  createdAt?: Date;
  submittedAt?: Date;
}

export interface BatchData {
  startBlock: bigint;
  endBlock: bigint;
  stateRoot: string;
  transactionsRoot: string;
  compressedData: string;
}



export interface BatchFeeShadowAccounting {
  batchNumber: bigint;
  l1TxHash?: string | null;
  l1GasUsed?: bigint | null;
  l1EffectiveGasPrice?: bigint | null;
  l1ExecutionFeeWei?: bigint | null;
  l1BlobGasUsed?: bigint | null;
  l1BlobGasPrice?: bigint | null;
  l1BlobFeeWei?: bigint | null;
  l1TotalFeeWei?: bigint | null;
  txCount?: number | null;
  withdrawalCount?: number | null;
  wireSize?: number | null;
  compressedSize?: number | null;
  l2FeeChargedWei?: bigint | null;
  feeDeltaWei?: bigint | null;
  daMode?: 'none' | 'calldata' | 'blob';
}

export type BlobTxLifecycleState =
  | 'CREATED'
  | 'SIGNED'
  | 'SENT'
  | 'MINED'
  | 'CONFIRMED'
  | 'VERIFIED'
  | 'FAILED_RETRYABLE'
  | 'FAILED_FATAL';

export interface BlobTxState {
  batchNumber: bigint;
  state: BlobTxLifecycleState;
  signerAddress?: string | null;
  nonce?: bigint | null;
  txHash?: string | null;
  replacementTxHash?: string | null;
  blobVersionedHashes?: string[] | null;
  daCommitment?: string | null;
  daDataHash?: string | null;
  daByteSize?: number | null;
  attempts?: number;
  failureReason?: string | null;
  l1BlockNumber?: bigint | null;
  confirmations?: number | null;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface BatchArtifact {
  batchNumber: bigint;
  wireHash: string;
  wireSize: number;
  codecVersion: number;
  codecSource: string;
  rawData: Buffer;
  compressionAlgorithm?: string | null;
  compressedData?: Buffer | null;
  compressedSize?: number | null;
  compressionRatio?: number | null;
  l1DataAvailability?: {
    mode: 'none' | 'calldata' | 'blob';
    daCommitment?: string | null;
    daDataHash?: string | null;
    daByteSize?: number | null;
    blobVersionedHashes?: string[] | null;
  } | null;
  createdAt?: Date;
}

// ───────────────────────────────────────────────────────
// SERVICE STATUS TYPES
// ───────────────────────────────────────────────────────

export interface ServiceStatus {
  l1Listener: ServiceState;
  l2Processor: ServiceState;
  l2WithdrawalListener: ServiceState;
  batchSubmitter: ServiceState;
  withdrawalFinalizer: ServiceState;
  l1GasPriceOracleUpdater?: ServiceState;
  l1Origin?: ServiceState;
}

export enum ServiceState {
  STOPPED = 'stopped',
  STARTING = 'starting',
  RUNNING = 'running',
  ERROR = 'error',
  STOPPING = 'stopping',
}

// ───────────────────────────────────────────────────────
// STATISTICS TYPES
// ───────────────────────────────────────────────────────

export interface SequencerStats {
  depositsProcessed: number;
  withdrawalsQueued: number;
  batchesSubmitted: number;
  lastBatchBlock: bigint;
  lastDepositTime?: Date;
  lastWithdrawalTime?: Date;
  lastBatchTime?: Date;
}

// ───────────────────────────────────────────────────────
// HEALTH CHECK TYPES
// ───────────────────────────────────────────────────────

export interface HealthCheckResponse {
  status: 'healthy' | 'unhealthy';
  timestamp: Date;
  services: ServiceStatus;
  stats: SequencerStats;
  uptime: number;
  relayer?: {
    status: ServiceState;
    pollIntervalMs: number;
    challengePeriodSeconds: number;
    lastRunAt: Date | null;
    lastSuccessAt: Date | null;
    lastErrorAt: Date | null;
    lastErrorMessage: string | null;
    inFlightCount: number;
  };
}

// ───────────────────────────────────────────────────────
// ERROR TYPES
// ───────────────────────────────────────────────────────

export class SequencerError extends Error {
  constructor(
    message: string,
    public code: string,
    public details?: any
  ) {
    super(message);
    this.name = 'SequencerError';
  }
}

export enum ErrorCode {
  CONFIG_ERROR = 'CONFIG_ERROR',
  DATABASE_ERROR = 'DATABASE_ERROR',
  RPC_ERROR = 'RPC_ERROR',
  CONTRACT_ERROR = 'CONTRACT_ERROR',
  PROCESSING_ERROR = 'PROCESSING_ERROR',
  BATCH_ERROR = 'BATCH_ERROR',
}
