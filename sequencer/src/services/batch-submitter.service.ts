import { ethers } from 'ethers';
import { MerkleTree } from 'merkletreejs';
import { Config, Withdrawal } from '../types';
import { logger, logService, logBatch } from '../utils/logger';
import {
  saveBatch,
  markBatchSubmitted,
  getUnqueuedWithdrawalsUpToBlock,
  markWithdrawalQueued,
  getLastSubmittedBlock,
  getSubmittedBatchesMissingTxHash,
  saveBatchWithdrawalSnapshot,
  saveBatchArtifact,
  getBatchWithdrawalSnapshot,
  getUnqueuedBatchWithdrawalSnapshot,
  upsertBlobTxLifecycle,
  saveBatchFeeShadowAccounting,
} from '../database/models';
import {
  getSharedL1Signer,
  isRecoverableL1NonceError,
  recoverSharedL1SignerNonce,
  runWithL1SendLock,
} from './l1-signer-coordinator.service';
import { BatchArtifactStore } from './batch-artifact-store.service';
import { buildBlobDAArtifact, computeBlobVersionedHashesCommitment } from './l1-blob-da.service';
import { retryWithDefaults, sleep } from '../utils/retry';
import {
  BatchBoundaryCandidate,
  SmartBatchPlan,
  chooseSmartBatchPlan,
  estimateBatchWireBytes,
} from './batch-planner';

const L1_RECEIPT_TIMEOUT_MS = parseInt(process.env.L1_RECEIPT_TIMEOUT_MS || '120000');
const L1_TX_MIN_MAX_FEE_GWEI = process.env.L1_TX_MIN_MAX_FEE_GWEI || process.env.L1_TX_MAX_FEE_GWEI || '30';
const L1_TX_MIN_PRIORITY_FEE_GWEI = process.env.L1_TX_MIN_PRIORITY_FEE_GWEI || process.env.L1_TX_PRIORITY_FEE_GWEI || '1';
const L1_TX_BASE_FEE_MULTIPLIER_BPS = BigInt(process.env.L1_TX_BASE_FEE_MULTIPLIER_BPS || '25000');
const L1_TX_MAX_FEE_CAP_GWEI = process.env.L1_TX_MAX_FEE_CAP_GWEI || '150';
const L1_TX_PRIORITY_FEE_CAP_GWEI = process.env.L1_TX_PRIORITY_FEE_CAP_GWEI || '5';
const L1_EVENT_RECONCILE_LOOKBACK_BLOCKS = parseInt(
  process.env.L1_EVENT_RECONCILE_LOOKBACK_BLOCKS || '500000'
);
const L1_EVENT_QUERY_CHUNK_BLOCKS = parseInt(process.env.L1_EVENT_QUERY_CHUNK_BLOCKS || '5000');
const WITHDRAWAL_QUEUE_CONCURRENCY = Math.max(
  1,
  parseInt(process.env.L1_WITHDRAWAL_QUEUE_CONCURRENCY || '1', 10)
);
const WITHDRAWAL_MAX_PER_SENDER_PER_BATCH = Math.max(
  1,
  parseInt(process.env.WITHDRAWAL_MAX_PER_SENDER_PER_BATCH || '10', 10)
);
const WITHDRAWAL_MAX_PER_BATCH = Math.max(
  1,
  parseInt(process.env.WITHDRAWAL_MAX_PER_BATCH || '500', 10)
);
const WITHDRAWAL_CANDIDATE_LIMIT = Math.max(
  WITHDRAWAL_MAX_PER_BATCH,
  parseInt(process.env.WITHDRAWAL_CANDIDATE_LIMIT || String(WITHDRAWAL_MAX_PER_BATCH * 10), 10)
);
const WITHDRAWAL_BACKLOG_CANDIDATE_SLOTS = Math.max(
  0,
  parseInt(process.env.WITHDRAWAL_BACKLOG_CANDIDATE_SLOTS || String(WITHDRAWAL_MAX_PER_BATCH), 10)
);
const WITHDRAWAL_QUEUE_PER_PASS = Math.max(
  0,
  parseInt(process.env.WITHDRAWAL_QUEUE_PER_PASS || '60', 10)
);
const WITHDRAWAL_QUEUE_CHUNK_SIZE = Math.max(
  1,
  Math.min(50, parseInt(process.env.WITHDRAWAL_QUEUE_CHUNK_SIZE || '5', 10))
);
const WITHDRAWAL_QUEUE_BATCH_BASE_GAS = BigInt(
  process.env.WITHDRAWAL_QUEUE_BATCH_BASE_GAS || '150000'
);
const WITHDRAWAL_QUEUE_BATCH_PER_ITEM_GAS = BigInt(
  process.env.WITHDRAWAL_QUEUE_BATCH_PER_ITEM_GAS || '120000'
);
const WITHDRAWAL_QUEUE_GAS_SAFETY_BPS = BigInt(
  process.env.WITHDRAWAL_QUEUE_GAS_SAFETY_BPS || '12500'
);
const WITHDRAWAL_PRIORITY_IDS = (process.env.WITHDRAWAL_PRIORITY_IDS || '')
  .split(',')
  .map((id) => id.trim())
  .filter((id) => /^0x[0-9a-fA-F]{64}$/.test(id));
const BATCH_CATCHUP_SKIP_WITHDRAWAL_QUEUE_BLOCKS = Math.max(
  0,
  parseInt(process.env.BATCH_CATCHUP_SKIP_WITHDRAWAL_QUEUE_BLOCKS || '5000', 10)
);
const BATCH_CATCHUP_MAX_BLOCK_STEP = Math.max(
  0,
  parseInt(process.env.BATCH_CATCHUP_MAX_BLOCK_STEP || '0', 10)
);
const SMART_BATCH_MAX_TX_COUNT = Math.max(
  1,
  parseInt(process.env.SMART_BATCH_MAX_TX_COUNT || '9500', 10)
);
const SMART_BATCH_MAX_WIRE_BYTES = Math.max(
  1024,
  parseInt(process.env.SMART_BATCH_MAX_WIRE_BYTES || String(15 * 1024 * 1024), 10)
);
const SMART_BATCH_MAX_DELAY_BLOCKS = Math.max(
  0,
  parseInt(process.env.SMART_BATCH_MAX_DELAY_BLOCKS || String(BATCH_CATCHUP_MAX_BLOCK_STEP || 0), 10)
);
const SMART_BATCH_URGENT_WITHDRAWAL_THRESHOLD = Math.max(
  0,
  parseInt(process.env.SMART_BATCH_URGENT_WITHDRAWAL_THRESHOLD || '250', 10)
);
const SMART_BATCH_CHEAP_GAS_MAX_FEE_GWEI = process.env.SMART_BATCH_CHEAP_GAS_MAX_FEE_GWEI || '';
const BATCH_WIRE_INTEGRITY_REQUIRED = !['0', 'false', 'no', 'off'].includes(
  (process.env.BATCH_WIRE_INTEGRITY_REQUIRED || 'true').toLowerCase()
);
const TEQOIN_CORE_SHADOW_MODE = ['1', 'true', 'yes', 'on'].includes(
  (process.env.TEQOIN_CORE_SHADOW_MODE || '').toLowerCase()
);
const TEQOIN_CORE_FAIL_ON_MISMATCH = ['1', 'true', 'yes', 'on'].includes(
  (process.env.TEQOIN_CORE_FAIL_ON_MISMATCH || '').toLowerCase()
);
const TEQOIN_CORE_PROOF_SAMPLE_COUNT = Math.max(
  1,
  parseInt(process.env.TEQOIN_CORE_PROOF_SAMPLE_COUNT || '10', 10)
);
const TEQOIN_CORE_NATIVE_PATH =
  process.env.TEQOIN_CORE_NATIVE_PATH || '/data/TeQoin/teqoin-core';
const TEQOIN_CORE_MERKLE_LIVE_MODE = !['0', 'false', 'no', 'off'].includes(
  (process.env.TEQOIN_CORE_MERKLE_LIVE_MODE || 'true').toLowerCase()
);
const TEQOIN_CORE_BATCH_CODEC_SHADOW_MODE = ['1', 'true', 'yes', 'on'].includes(
  (process.env.TEQOIN_CORE_BATCH_CODEC_SHADOW_MODE || process.env.TEQOIN_CORE_SHADOW_MODE || '').toLowerCase()
);
const TEQOIN_CORE_BATCH_CODEC_FAIL_ON_MISMATCH = ['1', 'true', 'yes', 'on'].includes(
  (process.env.TEQOIN_CORE_BATCH_CODEC_FAIL_ON_MISMATCH || '').toLowerCase()
);
const L1_DA_MODE = (process.env.L1_DA_MODE || 'none').trim().toLowerCase();
const L1_DA_CALLDATA_ENABLED = L1_DA_MODE === 'calldata';
const L1_DA_BLOB_ENABLED = L1_DA_MODE === 'blob';
// Geth rejects oversized txs before they reach consensus. Keep calldata DA
// explicit and bounded; large production batches should use blob DA instead.
const L1_DA_CALLDATA_MAX_BYTES = parseInt(process.env.L1_DA_CALLDATA_MAX_BYTES || '120000', 10);
const L1_BLOB_BASE_FEE_MULTIPLIER_BPS = BigInt(process.env.L1_BLOB_BASE_FEE_MULTIPLIER_BPS || '25000');
const L1_BLOB_MAX_FEE_CAP_GWEI = process.env.L1_BLOB_MAX_FEE_CAP_GWEI || '150';


// ═══════════════════════════════════════════════════════
// BATCH SUBMITTER SERVICE (FIXED)
// Purpose: Submit L2 batches to L1 with withdrawal Merkle proofs
// ═══════════════════════════════════════════════════════

interface L1Relayer {
  key: string;
  address: string;
  signer: ethers.NonceManager;
  sequencerFacet: ethers.Contract;
  bridgeFacet: ethers.Contract;
}

interface NativeMerkleProof {
  leafHash: string;
  proof: string[];
  proofRaw: Buffer;
}

interface NativeBatchMerkleResult {
  root: string;
  leafCount: number;
  proofs: NativeMerkleProof[];
}

interface WithdrawalMerkleArtifacts {
  root: string;
  source: 'rust' | 'js';
  leafCount: number;
  getProof(withdrawal: Withdrawal): string[];
}

interface BatchBlockData {
  blockHashes: string[];
  transactionHashes: string[];
  transactionBytes: number;
  timestamp: number;
  endBlockHash: string;
  preStateRoot: string;
  postStateRoot: string;
}

interface BatchCompressionArtifact {
  data?: Buffer;
  algorithm: string;
  rawSize: number;
  compressedSize: number;
  ratio: number;
  savedBytes: number;
}

interface BatchWireArtifact {
  encodedHash: string;
  encodedSize: number;
  txCount: number;
  withdrawalCount: number;
  transactionsRoot: string;
  compression: BatchCompressionArtifact | null;
  source: 'rust' | 'js-fallback' | 'skipped-empty';
  encodedData?: Buffer;
}

interface SmartBatchBuildResult {
  plan: SmartBatchPlan;
  fetchedBlocks: Array<ethers.Block & { transactions: string[] }>;
}

interface NativeTeqoinCore {
  buildTreeWithAllProofs(withdrawals: Array<{
    withdrawalId: string;
    tokenAddress: string;
    recipient: string;
    amount: string;
  }>): NativeBatchMerkleResult;
  emptyWithdrawalsRoot(): string;
  encodeBatch(header: {
    batchNumber: number;
    l2StartBlock: number;
    l2EndBlock: number;
    timestamp: number;
    preStateRoot: string;
    postStateRoot: string;
    transactionsRoot?: string;
    withdrawalsRoot: string;
  }, transactions: Buffer[], withdrawals: Array<{
    withdrawalId: string;
    tokenAddress: string;
    recipient: string;
    amount: string;
  }>): {
    data: Buffer;
    hash: string;
    size: number;
    txCount: number;
    withdrawalCount: number;
  };
  validateBatch(data: Buffer): {
    valid: boolean;
    errors: string[];
  };
  compressBrotli?(data: Buffer): {
    data: Buffer;
    algorithm: string;
    rawSize: number;
    compressedSize: number;
    ratio: number;
  };
  compressBest?(data: Buffer): {
    data: Buffer;
    algorithm: string;
    rawSize: number;
    compressedSize: number;
    ratio: number;
  };
}

export class BatchSubmitterService {
  private l1Provider: ethers.JsonRpcProvider | null = null;
  private l2Provider: ethers.JsonRpcProvider | null = null;
  private sequencerFacet: ethers.Contract | null = null;
  private bridgeFacet: ethers.Contract | null = null;
  private batchRelayers: L1Relayer[] = [];
  private queueRelayers: L1Relayer[] = [];
  private queueRelayerIndex: number = 0;
  private isRunning: boolean = false;
  private isSubmitting: boolean = false;
  private intervalId: NodeJS.Timeout | null = null;
  private catchUpScheduled: boolean = false;
  private readonly quarantinedWithdrawalSenders: Set<string>;
  private readonly nativeCore: NativeTeqoinCore | null = null;
  private readonly artifactStore = new BatchArtifactStore();

  constructor(private config: Config) {
    this.quarantinedWithdrawalSenders = new Set(
      config.sequencer.withdrawalQuarantineSenders.map((sender) => sender.toLowerCase())
    );

    if (
      TEQOIN_CORE_MERKLE_LIVE_MODE
      || TEQOIN_CORE_SHADOW_MODE
      || TEQOIN_CORE_BATCH_CODEC_SHADOW_MODE
    ) {
      try {
        this.nativeCore = require(TEQOIN_CORE_NATIVE_PATH) as NativeTeqoinCore;
        logger.info('TeQoin Rust core loaded', {
          nativePath: TEQOIN_CORE_NATIVE_PATH,
          merkleLiveMode: TEQOIN_CORE_MERKLE_LIVE_MODE,
          shadowMode: TEQOIN_CORE_SHADOW_MODE,
          failOnMismatch: TEQOIN_CORE_FAIL_ON_MISMATCH,
          proofSampleCount: TEQOIN_CORE_PROOF_SAMPLE_COUNT,
          batchCodecShadowMode: TEQOIN_CORE_BATCH_CODEC_SHADOW_MODE,
          batchCodecFailOnMismatch: TEQOIN_CORE_BATCH_CODEC_FAIL_ON_MISMATCH,
        });
      } catch (error: any) {
        logger.error('Failed to load TeQoin Rust core; JS fallback remains active', {
          nativePath: TEQOIN_CORE_NATIVE_PATH,
          error: error?.message || String(error),
        });
      }
    }
  }

  /**
   * Start batch submission
   */
  async start(): Promise<void> {
    logService('BATCH-SUBMITTER', 'Starting...');

    try {
      // Connect to L1
      const batchKeys = this.getPrivateKeyList(
        'L1_BATCH_PRIVATE_KEYS',
        this.config.sequencer.privateKey
      );
      const queueKeys = this.getPrivateKeyList(
        'L1_WITHDRAWAL_QUEUE_PRIVATE_KEYS',
        this.config.sequencer.privateKey
      );
      const firstShared = getSharedL1Signer(this.config.l1.rpcUrl, batchKeys[0]);
      this.l1Provider = firstShared.provider;

      // Connect to L2
      this.l2Provider = new ethers.JsonRpcProvider(this.config.l2.rpcUrl);

      this.batchRelayers = await this.createRelayers(batchKeys);
      this.queueRelayers = await this.createRelayers(queueKeys);

      // Read-only contract instance
      this.sequencerFacet = new ethers.Contract(
        this.config.l1.diamondAddress,
        SEQUENCER_FACET_ABI,
        this.l1Provider
      );
      this.bridgeFacet = new ethers.Contract(
        this.config.l1.diamondAddress,
        BRIDGE_FACET_ABI,
        this.l1Provider
      );

      this.isRunning = true;

      await this.syncSubmittedBatchesFromL1();
      await this.backfillMissingBatchTxHashes();
      this.scheduleCatchUp();

      // Start batch submission loop
      this.intervalId = setInterval(() => {
        this.submitBatch().catch((error) => {
          logger.error('Error in batch submission loop', { error });
        });
      }, this.config.batch.interval * 1000);

      logService('BATCH-SUBMITTER', 'Started successfully', {
        diamondAddress: this.config.l1.diamondAddress,
        batchSize: this.config.batch.size,
        batchInterval: this.config.batch.interval,
        batchRelayers: this.batchRelayers.map((relayer) => relayer.address),
        queueRelayers: this.queueRelayers.map((relayer) => relayer.address),
        quarantinedWithdrawalSenders: Array.from(this.quarantinedWithdrawalSenders),
      });

    } catch (error) {
      logService('BATCH-SUBMITTER', 'Failed to start', { error });
      throw error;
    }
  }

  /**
   * Submit batch to L1 with withdrawal Merkle proofs
   */
  private async submitBatch(): Promise<void> {
    if (!this.isRunning || this.isSubmitting) {
      return;
    }

    this.isSubmitting = true;
    let shouldContinueCatchUp = false;
    let targetBatchForFailure: bigint | null = null;

    try {
      await this.syncSubmittedBatchesFromL1();
      await this.backfillMissingBatchTxHashes();

      // Get current L2 block
      const currentBlock = await this.l2Provider!.getBlockNumber();

      // Get last submitted block from L1
      const lastSubmitted = await this.sequencerFacet!.getLatestL2Block();

      const smartBatch = await this.buildSmartBatchPlan(
        BigInt(lastSubmitted),
        BigInt(currentBlock)
      );

      // Check if L2 has reached rotation boundary
      if (!smartBatch) {
        await this.drainLatestSubmittedBatchSnapshot(BigInt(lastSubmitted));

        const nextRotationBlock = BigInt(lastSubmitted) + BigInt(this.config.batch.size);
        const blocksRemaining = nextRotationBlock - BigInt(currentBlock);
        logService('BATCH-SUBMITTER', 'Waiting for next rotation boundary', {
          currentBlock,
          nextRotation: nextRotationBlock.toString(),
          blocksRemaining: blocksRemaining.toString(),
        });
        this.scheduleCatchUpWithDelay(this.getBoundaryRecheckDelayMs(blocksRemaining));
        return;
      }

      const batchPlan = smartBatch.plan;
      const nextRotationBlock = batchPlan.endBlock;
      const startBlock = batchPlan.startBlock;
      const endBlock = batchPlan.endBlock;
      const batchNumber = batchPlan.batchNumber;
      targetBatchForFailure = batchNumber;

      logBatch(nextRotationBlock, `Preparing smart batch for block ${nextRotationBlock}`, {
        reason: batchPlan.reason,
        startBlock: startBlock.toString(),
        endBlock: endBlock.toString(),
        txCount: batchPlan.txCount,
        txBytes: batchPlan.txBytes,
        estimatedEncodedBytes: batchPlan.estimatedEncodedBytes,
      });

      // ═══════════════════════════════════════════════════════
      // STEP 1: Fetch all still-unqueued withdrawals up to this batch boundary.
      // Immediate hotfix:
      // The L1 bridge verifies proofs against the latest submitted root only.
      // If an older withdrawal misses its original batch window, it must be
      // included in the newest submitted root so it can still be queued.
      // ═══════════════════════════════════════════════════════
      const candidateWithdrawals = await getUnqueuedWithdrawalsUpToBlock(
        endBlock,
        WITHDRAWAL_CANDIDATE_LIMIT,
        WITHDRAWAL_BACKLOG_CANDIDATE_SLOTS,
        WITHDRAWAL_PRIORITY_IDS
      );
      const withdrawals = this.selectFairWithdrawalBatch(candidateWithdrawals);

      logBatch(nextRotationBlock, `Selected ${withdrawals.length}/${candidateWithdrawals.length} candidate withdrawals to include in latest root`, {
        maxPerSender: WITHDRAWAL_MAX_PER_SENDER_PER_BATCH,
        maxPerBatch: WITHDRAWAL_MAX_PER_BATCH,
        candidateLimit: WITHDRAWAL_CANDIDATE_LIMIT,
        backlogCandidateSlots: WITHDRAWAL_BACKLOG_CANDIDATE_SLOTS,
        skipped: candidateWithdrawals.length - withdrawals.length,
      });

      // ═══════════════════════════════════════════════════════
      // STEP 2: Build Merkle tree from withdrawals
      // ═══════════════════════════════════════════════════════
      const merkleArtifacts = await this.buildWithdrawalMerkleArtifacts(
        nextRotationBlock,
        withdrawals,
        'batch-submit'
      );
      const merkleRoot = merkleArtifacts.root;

      // ═══════════════════════════════════════════════════════
      // STEP 3: Build canonical batch wire artifact.
      // The Rust batch codec recomputes transactionsRoot + withdrawalsRoot from
      // the exact payload we intend to commit. This is the integrity gate before
      // we submit roots to L1.
      // ═══════════════════════════════════════════════════════
      const blockData = this.buildBatchBlockData(
        startBlock,
        endBlock,
        smartBatch.fetchedBlocks
      );
      const stateRoots = await this.fetchBatchStateRoots(startBlock, endBlock);
      const wireArtifact = this.buildAndValidateBatchWireArtifact({
        batchNumber,
        startBlock,
        endBlock,
        preStateRoot: stateRoots.preStateRoot,
        postStateRoot: stateRoots.postStateRoot,
        merkleRoot,
        blockTimestamp: blockData.timestamp,
        transactionHashes: blockData.transactionHashes,
        withdrawals,
        phase: 'batch-submit',
      });
      const transactionsRoot = wireArtifact.transactionsRoot;

      await saveBatchWithdrawalSnapshot(batchNumber, withdrawals);

      // ═══════════════════════════════════════════════════════
      // STEP 4: Submit batch to L1
      // ═══════════════════════════════════════════════════════
      logBatch(nextRotationBlock, 'Submitting batch to L1...', {
        smartBatchReason: batchPlan.reason,
        preStateRoot: stateRoots.preStateRoot,
        postStateRoot: stateRoots.postStateRoot,
        transactionsRoot,
        withdrawalsRoot: merkleRoot,
        wireHash: wireArtifact.encodedHash,
        wireSize: wireArtifact.encodedSize,
        txCount: wireArtifact.txCount,
        withdrawalCount: wireArtifact.withdrawalCount,
        compression: wireArtifact.compression,
      });
      const batchRelayer = await this.getBatchRelayerForBlock(nextRotationBlock);
      if (!batchRelayer) {
        logger.error('No configured batch relayer matches current L1 sequencer turn', {
          batchEndBlock: nextRotationBlock.toString(),
          activeTurn: await this.sequencerFacet!.getCurrentSequencer(nextRotationBlock),
          configuredBatchRelayers: this.batchRelayers.map((relayer) => relayer.address),
        });
        this.scheduleCatchUpWithDelay(10000);
        return;
      }

      if (await this.hasPendingL1SignerTransactions(batchRelayer)) {
        this.scheduleCatchUpWithDelay(5000);
        return;
      }

      let blobLifecycle: any = null;

      const submitTx = await retryWithDefaults(async () => {
        try {
          return await runWithL1SendLock(batchRelayer.key, async () => {
            const feeOverrides = await this.getL1FeeOverrides();
            if (L1_DA_CALLDATA_ENABLED || L1_DA_BLOB_ENABLED) {
              if (!wireArtifact.encodedData || wireArtifact.source !== 'rust') {
                throw new Error(`L1 ${L1_DA_MODE} DA requires Rust wire artifact bytes`);
              }
            }
            if (L1_DA_CALLDATA_ENABLED) {
              if (wireArtifact.encodedSize > L1_DA_CALLDATA_MAX_BYTES) {
                throw new Error(
                  `L1 calldata DA batch is too large for safe single-tx posting: ` +
                  `${wireArtifact.encodedSize} bytes > ${L1_DA_CALLDATA_MAX_BYTES} bytes. ` +
                  `Use L1_DA_MODE=blob or reduce batch size/encoding size.`
                );
              }
              return await batchRelayer.sequencerFacet.submitStateBatchWithCalldata(
                batchNumber,              // batchNumber
                startBlock,               // l2StartBlock
                endBlock,                 // l2EndBlock
                stateRoots.preStateRoot,  // preStateRoot
                stateRoots.postStateRoot, // postStateRoot
                transactionsRoot,         // transactionsRoot
                merkleRoot,               // withdrawalsRoot
                wireArtifact.encodedData, // canonical batch bytes posted to Ethereum L1 calldata
                feeOverrides
              );
            }
            if (L1_DA_BLOB_ENABLED) {
              const blobArtifact = buildBlobDAArtifact(wireArtifact.encodedData!);
              blobLifecycle = {
                blobVersionedHashes: blobArtifact.blobVersionedHashes,
                daCommitment: computeBlobVersionedHashesCommitment(blobArtifact.blobVersionedHashes),
                daDataHash: blobArtifact.batchDataHash,
                daByteSize: blobArtifact.batchDataSize,
              };
              await upsertBlobTxLifecycle({
                batchNumber,
                state: 'CREATED',
                signerAddress: batchRelayer.address,
                blobVersionedHashes: blobLifecycle.blobVersionedHashes,
                daCommitment: blobLifecycle.daCommitment,
                daDataHash: blobLifecycle.daDataHash,
                daByteSize: blobLifecycle.daByteSize,
                attempts: 1,
              });
              const blobFeeOverrides = await this.getL1BlobFeeOverrides();
              await upsertBlobTxLifecycle({
                batchNumber,
                state: 'SIGNED',
                signerAddress: batchRelayer.address,
                blobVersionedHashes: blobLifecycle.blobVersionedHashes,
                daCommitment: blobLifecycle.daCommitment,
                daDataHash: blobLifecycle.daDataHash,
                daByteSize: blobLifecycle.daByteSize,
                attempts: 1,
              });
              return await batchRelayer.sequencerFacet.submitStateBatchWithBlob(
                batchNumber,
                startBlock,
                endBlock,
                stateRoots.preStateRoot,
                stateRoots.postStateRoot,
                transactionsRoot,
                merkleRoot,
                blobArtifact.blobVersionedHashes,
                blobArtifact.batchDataHash,
                blobArtifact.batchDataSize,
                {
                  ...feeOverrides,
                  ...blobFeeOverrides,
                  type: 3,
                  blobs: blobArtifact.sidecars.map((sidecar) => ({
                    data: sidecar.blob,
                    commitment: sidecar.commitment,
                    proof: sidecar.proof,
                  })),
                  blobVersionedHashes: blobArtifact.blobVersionedHashes,
                }
              );
            }
            return await batchRelayer.sequencerFacet.submitStateBatch(
              batchNumber,              // batchNumber
              startBlock,               // l2StartBlock
              endBlock,                 // l2EndBlock
              stateRoots.preStateRoot,  // preStateRoot
              stateRoots.postStateRoot, // postStateRoot
              transactionsRoot,         // transactionsRoot
              merkleRoot,               // withdrawalsRoot
              feeOverrides
            );
          });
        } catch (error) {
          if (isRecoverableL1NonceError(error)) {
            const pendingNonce = await recoverSharedL1SignerNonce(batchRelayer.key);
            logger.warn('Recovered shared L1 signer nonce after batch submit conflict', {
              batchEndBlock: nextRotationBlock.toString(),
              relayer: batchRelayer.address,
              pendingNonce,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          throw error;
        }
      });

      logBatch(nextRotationBlock, 'Batch transaction sent', { hash: submitTx.hash });
      const sentBlobLifecycle = blobLifecycle;
      if (L1_DA_BLOB_ENABLED && sentBlobLifecycle) {
        await upsertBlobTxLifecycle({
          batchNumber,
          state: 'SENT',
          signerAddress: batchRelayer.address,
          txHash: submitTx.hash,
          blobVersionedHashes: sentBlobLifecycle.blobVersionedHashes,
          daCommitment: sentBlobLifecycle.daCommitment,
          daDataHash: sentBlobLifecycle.daDataHash,
          daByteSize: sentBlobLifecycle.daByteSize,
          attempts: 1,
        });
      }

      const submitReceipt = await this.waitForL1Receipt(
        submitTx.hash,
        1,
        `submit batch ${nextRotationBlock.toString()}`
      );

      if (!submitReceipt) {
        await recoverSharedL1SignerNonce(batchRelayer.key);
        if (L1_DA_BLOB_ENABLED) {
          await upsertBlobTxLifecycle({
            batchNumber,
            state: 'FAILED_RETRYABLE',
            signerAddress: batchRelayer.address,
            txHash: submitTx.hash,
            failureReason: 'receipt timeout',
            attempts: 1,
          });
        }
        logBatch(nextRotationBlock, 'Batch receipt timed out; will reconcile before retrying', {
          txHash: submitTx.hash,
          relayer: batchRelayer.address,
        });
        this.scheduleCatchUpWithDelay(30000);
        return;
      }

      if (submitReceipt.status !== 1) {
        if (L1_DA_BLOB_ENABLED) {
          await upsertBlobTxLifecycle({
            batchNumber,
            state: 'FAILED_FATAL',
            signerAddress: batchRelayer.address,
            txHash: submitTx.hash,
            failureReason: 'receipt status 0',
            l1BlockNumber: BigInt(submitReceipt.blockNumber),
            attempts: 1,
          });
        }
        throw new Error('Batch submission failed');
      }

      if (L1_DA_BLOB_ENABLED) {
        await upsertBlobTxLifecycle({
          batchNumber,
          state: 'MINED',
          signerAddress: batchRelayer.address,
          txHash: submitTx.hash,
          l1BlockNumber: BigInt(submitReceipt.blockNumber),
          confirmations: 1,
          attempts: 1,
        });
        await upsertBlobTxLifecycle({
          batchNumber,
          state: 'CONFIRMED',
          signerAddress: batchRelayer.address,
          txHash: submitTx.hash,
          l1BlockNumber: BigInt(submitReceipt.blockNumber),
          confirmations: 1,
          attempts: 1,
        });
      }

      logBatch(nextRotationBlock, 'Batch submitted successfully', {
        txHash: submitTx.hash,
        gasUsed: submitReceipt.gasUsed.toString(),
      });

      // Persist the submitted batch immediately after L1 confirmation so a
      // restart during withdrawal queueing cannot leave the DB behind chain state.
      await saveBatch({
        batchNumber,
        l2StartBlock: startBlock,
        l2EndBlock: endBlock,
        stateRoot: stateRoots.postStateRoot,
        preStateRoot: stateRoots.preStateRoot,
        postStateRoot: stateRoots.postStateRoot,
        withdrawalsRoot: merkleRoot,
        wireHash: wireArtifact.encodedHash,
        wireSize: wireArtifact.encodedSize,
        transactionsRoot,
        submitted: false,
      });

      await this.recordBatchFeeShadowAccounting({
        batchNumber,
        txHash: submitTx.hash,
        receipt: submitReceipt,
        txCount: batchPlan.txCount,
        withdrawalCount: withdrawals.length,
        wireArtifact,
      });

      if (wireArtifact.encodedData && wireArtifact.source === 'rust') {
        await saveBatchArtifact({
          batchNumber,
          wireHash: wireArtifact.encodedHash,
          wireSize: wireArtifact.encodedSize,
          codecVersion: 1,
          codecSource: wireArtifact.source,
          rawData: wireArtifact.encodedData,
          compressionAlgorithm: wireArtifact.compression?.algorithm || null,
          compressedData: wireArtifact.compression?.data || null,
          compressedSize: wireArtifact.compression?.compressedSize ?? null,
          compressionRatio: wireArtifact.compression?.ratio ?? null,
          l1DataAvailability: {
            mode: L1_DA_CALLDATA_ENABLED ? 'calldata' : L1_DA_BLOB_ENABLED ? 'blob' : 'none',
            daCommitment: L1_DA_CALLDATA_ENABLED ? wireArtifact.encodedHash : L1_DA_BLOB_ENABLED && wireArtifact.encodedData ? computeBlobVersionedHashesCommitment(buildBlobDAArtifact(wireArtifact.encodedData).blobVersionedHashes) : null,
            daDataHash: (L1_DA_CALLDATA_ENABLED || L1_DA_BLOB_ENABLED) ? wireArtifact.encodedHash : null,
            daByteSize: (L1_DA_CALLDATA_ENABLED || L1_DA_BLOB_ENABLED) ? wireArtifact.encodedSize : null,
            blobVersionedHashes: L1_DA_BLOB_ENABLED && wireArtifact.encodedData ? buildBlobDAArtifact(wireArtifact.encodedData).blobVersionedHashes : null,
          },
        });
        const manifest = await this.artifactStore.publish({
          batchNumber,
          l2StartBlock: startBlock,
          l2EndBlock: endBlock,
          l1TxHash: submitTx.hash,
          chainId: this.config.l1.chainId,
          diamondAddress: this.config.l1.diamondAddress,
          wireHash: wireArtifact.encodedHash,
          wireSize: wireArtifact.encodedSize,
          rawData: wireArtifact.encodedData,
          compressionAlgorithm: wireArtifact.compression?.algorithm || null,
          compressedData: wireArtifact.compression?.data || null,
          compressedSize: wireArtifact.compression?.compressedSize ?? null,
          compressionRatio: wireArtifact.compression?.ratio ?? null,
          l1DataAvailability: {
            mode: L1_DA_CALLDATA_ENABLED ? 'calldata' : L1_DA_BLOB_ENABLED ? 'blob' : 'none',
            daCommitment: L1_DA_CALLDATA_ENABLED ? wireArtifact.encodedHash : L1_DA_BLOB_ENABLED && wireArtifact.encodedData ? computeBlobVersionedHashesCommitment(buildBlobDAArtifact(wireArtifact.encodedData).blobVersionedHashes) : null,
            daDataHash: (L1_DA_CALLDATA_ENABLED || L1_DA_BLOB_ENABLED) ? wireArtifact.encodedHash : null,
            daByteSize: (L1_DA_CALLDATA_ENABLED || L1_DA_BLOB_ENABLED) ? wireArtifact.encodedSize : null,
            blobVersionedHashes: L1_DA_BLOB_ENABLED && wireArtifact.encodedData ? buildBlobDAArtifact(wireArtifact.encodedData).blobVersionedHashes : null,
          },
        });
        logger.info('Batch artifact published to signed object store', {
          batchNumber: batchNumber.toString(),
          manifestHash: manifest.manifestHash,
          signer: manifest.signer,
          wireHash: manifest.wireHash,
          rawObject: manifest.rawObject,
          compressedObject: manifest.compression?.compressedObject || null,
          l1DataAvailability: manifest.l1DataAvailability,
        });
      } else {
        logger.warn('Batch artifact was not persisted because Rust wire artifact bytes are unavailable', {
          batchNumber: batchNumber.toString(),
          source: wireArtifact.source,
        });
      }
      await markBatchSubmitted(batchNumber, submitTx.hash);
      const verifiedBlobLifecycle = blobLifecycle;
      if (L1_DA_BLOB_ENABLED && verifiedBlobLifecycle) {
        await upsertBlobTxLifecycle({
          batchNumber,
          state: 'VERIFIED',
          signerAddress: batchRelayer.address,
          txHash: submitTx.hash,
          l1BlockNumber: BigInt(submitReceipt.blockNumber),
          confirmations: 1,
          blobVersionedHashes: verifiedBlobLifecycle.blobVersionedHashes,
          daCommitment: verifiedBlobLifecycle.daCommitment,
          daDataHash: verifiedBlobLifecycle.daDataHash,
          daByteSize: verifiedBlobLifecycle.daByteSize,
          attempts: 1,
        });
      }

      // ═══════════════════════════════════════════════════════
      // STEP 5: Queue each withdrawal on L1 with Merkle proof
      // ═══════════════════════════════════════════════════════
      if (withdrawals.length > 0) {
        const latestL2BlockBeforeQueue = await this.l2Provider!.getBlockNumber();
        const catchUpLagBlocks = BigInt(latestL2BlockBeforeQueue) - nextRotationBlock;

        if (
          BATCH_CATCHUP_SKIP_WITHDRAWAL_QUEUE_BLOCKS > 0 &&
          catchUpLagBlocks > BigInt(BATCH_CATCHUP_SKIP_WITHDRAWAL_QUEUE_BLOCKS)
        ) {
          logBatch(nextRotationBlock, 'Skipping withdrawal queue pass while batch submitter catches up', {
            l2Head: latestL2BlockBeforeQueue,
            catchUpLagBlocks: catchUpLagBlocks.toString(),
            skipThresholdBlocks: BATCH_CATCHUP_SKIP_WITHDRAWAL_QUEUE_BLOCKS,
            withdrawalsInRoot: withdrawals.length,
          });
        } else {
          try {
            await this.queueWithdrawalsForTree(
              nextRotationBlock,
              this.limitWithdrawalQueuePass(withdrawals),
              merkleArtifacts
            );
          } catch (error: any) {
            logger.error('Withdrawal queueing failed after successful batch submit', {
              batchEndBlock: nextRotationBlock.toString(),
              batchNumber: batchNumber.toString(),
              l1BatchTxHash: submitTx.hash,
              withdrawalsInRoot: withdrawals.length,
              queuedPassLimit: WITHDRAWAL_QUEUE_PER_PASS,
              queueChunkSize: WITHDRAWAL_QUEUE_CHUNK_SIZE,
              error: this.formatL1QueueError(error),
              stack: error.stack,
            });
          }
        }
      }

      logBatch(batchNumber, 'Batch processing complete', {
        withdrawalsProcessed: withdrawals.length,
      });

      const latestL2Block = await this.l2Provider!.getBlockNumber();
      const latestSubmittedAfterRun = BigInt(await this.sequencerFacet!.getLatestL2Block());
      shouldContinueCatchUp =
        BigInt(latestL2Block) >= latestSubmittedAfterRun + BigInt(this.config.batch.size);

    } catch (error: any) {
      if (L1_DA_BLOB_ENABLED) {
        try {
          // If we got far enough to know the target batch, keep a durable failure trail for operators.
          if (targetBatchForFailure !== null) {
            await upsertBlobTxLifecycle({
              batchNumber: targetBatchForFailure,
              state: isRecoverableL1NonceError(error) ? 'FAILED_RETRYABLE' : 'FAILED_FATAL',
              failureReason: error?.message || String(error),
              attempts: 1,
            });
          }
        } catch (lifecycleError) {
          logger.warn('Failed to persist blob tx lifecycle failure state', {
            error: lifecycleError instanceof Error ? lifecycleError.message : String(lifecycleError),
          });
        }
      }
      logger.error('Failed to submit batch', {
        error: this.formatL1QueueError(error),
        stack: error.stack,
      });
    } finally {
      this.isSubmitting = false;
      if (shouldContinueCatchUp) {
        this.scheduleCatchUp();
      }
    }
  }

  /**
   * Create Merkle leaf for withdrawal
   * MUST MATCH L1 CONTRACT V3: keccak256(keccak256(abi.encodePacked(withdrawalId, token, to, amount)))
   */
  private createWithdrawalLeaf(withdrawal: Withdrawal): Buffer {
    const encoded = ethers.solidityPacked(
      ['bytes32', 'address', 'address', 'uint256'],
      [
        withdrawal.withdrawalId,
        withdrawal.tokenAddress,
        withdrawal.recipient,
        withdrawal.amount,
      ]
    );

    const innerHash = ethers.keccak256(encoded);
    const leafHash = ethers.keccak256(innerHash);
    return Buffer.from(leafHash.slice(2), 'hex');
  }

  /**
   * Legacy L1 batches before BridgeFacet V3 stored roots built from:
   * keccak256(abi.encodePacked(withdrawalId, token, to, amount)).
   * Keep this only for draining already-submitted legacy snapshots.
   */
  private createLegacyWithdrawalLeaf(withdrawal: Withdrawal): Buffer {
    const encoded = ethers.solidityPacked(
      ['bytes32', 'address', 'address', 'uint256'],
      [
        withdrawal.withdrawalId,
        withdrawal.tokenAddress,
        withdrawal.recipient,
        withdrawal.amount,
      ]
    );

    const leafHash = ethers.keccak256(encoded);
    return Buffer.from(leafHash.slice(2), 'hex');
  }

  private async buildWithdrawalMerkleArtifacts(
    batchEndBlock: bigint,
    withdrawals: Withdrawal[],
    phase: 'batch-submit' | 'snapshot-drain'
  ): Promise<WithdrawalMerkleArtifacts> {
    if (withdrawals.length === 0) {
      const root = this.nativeCore?.emptyWithdrawalsRoot?.() || ethers.keccak256(ethers.toUtf8Bytes(""));
      logBatch(batchEndBlock, 'No withdrawals in batch, using empty withdrawal root', {
        phase,
        root,
      });
      return {
        root,
        source: this.nativeCore?.emptyWithdrawalsRoot ? 'rust' : 'js',
        leafCount: 0,
        getProof: () => [],
      };
    }

    const startedAt = Date.now();

    if (TEQOIN_CORE_MERKLE_LIVE_MODE && this.nativeCore?.buildTreeWithAllProofs) {
      try {
        const rustResult = this.nativeCore.buildTreeWithAllProofs(
          withdrawals.map((withdrawal) => ({
            withdrawalId: withdrawal.withdrawalId,
            tokenAddress: withdrawal.tokenAddress,
            recipient: withdrawal.recipient,
            amount: withdrawal.amount,
          }))
        );

        this.assertRustMerkleResultShape(batchEndBlock, withdrawals, rustResult, phase);

        if (TEQOIN_CORE_SHADOW_MODE) {
          this.verifyRustMerkleAgainstJs(batchEndBlock, withdrawals, rustResult, phase);
        }

        const proofByWithdrawalId = new Map<string, string[]>();
        rustResult.proofs.forEach((proof, index) => {
          proofByWithdrawalId.set(
            withdrawals[index].withdrawalId.toLowerCase(),
            proof.proof
          );
        });

        logBatch(batchEndBlock, 'Built Rust Merkle tree', {
          phase,
          leaves: withdrawals.length,
          merkleRoot: rustResult.root,
          durationMs: Date.now() - startedAt,
        });

        return {
          root: rustResult.root,
          source: 'rust',
          leafCount: rustResult.leafCount,
          getProof: (withdrawal: Withdrawal) => {
            const proof = proofByWithdrawalId.get(withdrawal.withdrawalId.toLowerCase());
            if (!proof) {
              throw new Error(`Rust Merkle proof missing for withdrawal ${withdrawal.withdrawalId}`);
            }
            return proof;
          },
        };
      } catch (error: any) {
        logger.error('Rust Merkle generation failed; falling back to JS', {
          phase,
          batchEndBlock: batchEndBlock.toString(),
          leaves: withdrawals.length,
          error: error?.message || String(error),
        });
      }
    }

    return this.buildJsWithdrawalMerkleArtifacts(batchEndBlock, withdrawals, phase, startedAt);
  }

  private buildJsWithdrawalMerkleArtifacts(
    batchEndBlock: bigint,
    withdrawals: Withdrawal[],
    phase: 'batch-submit' | 'snapshot-drain',
    startedAt: number = Date.now(),
    shouldLog: boolean = true
  ): WithdrawalMerkleArtifacts {
    const leaves = withdrawals.map(w => this.createWithdrawalLeaf(w));
    const merkleTree = new MerkleTree(leaves, ethers.keccak256, { sortPairs: true });
    const root = merkleTree.getHexRoot();

    if (shouldLog) {
      logBatch(batchEndBlock, 'Built JS Merkle tree', {
        phase,
        leaves: leaves.length,
        merkleRoot: root,
        durationMs: Date.now() - startedAt,
      });
    }

    return {
      root,
      source: 'js',
      leafCount: withdrawals.length,
      getProof: (withdrawal: Withdrawal) => {
        const leaf = this.createWithdrawalLeaf(withdrawal);
        return merkleTree.getHexProof(leaf);
      },
    };
  }

  private buildLegacyJsWithdrawalMerkleArtifacts(
    batchEndBlock: bigint,
    withdrawals: Withdrawal[],
    phase: 'snapshot-drain',
    startedAt: number = Date.now()
  ): WithdrawalMerkleArtifacts {
    const leaves = withdrawals.map(w => this.createLegacyWithdrawalLeaf(w));
    const merkleTree = new MerkleTree(leaves, ethers.keccak256, { sortPairs: true });
    const root = merkleTree.getHexRoot();

    logBatch(batchEndBlock, 'Built legacy JS Merkle tree for pre-V3 batch snapshot', {
      phase,
      leaves: leaves.length,
      merkleRoot: root,
      durationMs: Date.now() - startedAt,
    });

    return {
      root,
      source: 'js',
      leafCount: withdrawals.length,
      getProof: (withdrawal: Withdrawal) => {
        const leaf = this.createLegacyWithdrawalLeaf(withdrawal);
        return merkleTree.getHexProof(leaf);
      },
    };
  }

  private assertRustMerkleResultShape(
    batchEndBlock: bigint,
    withdrawals: Withdrawal[],
    rustResult: NativeBatchMerkleResult,
    phase: 'batch-submit' | 'snapshot-drain'
  ): void {
    this.assertRustShadowMatch(rustResult.leafCount === withdrawals.length, {
      message: 'Rust core leaf count mismatch',
      phase,
      batchEndBlock: batchEndBlock.toString(),
      expectedLeafCount: withdrawals.length,
      rustLeafCount: rustResult.leafCount,
    });

    this.assertRustShadowMatch(rustResult.proofs.length === withdrawals.length, {
      message: 'Rust core proof count mismatch',
      phase,
      batchEndBlock: batchEndBlock.toString(),
      expectedProofCount: withdrawals.length,
      rustProofCount: rustResult.proofs.length,
    });
  }

  private verifyRustMerkleAgainstJs(
    batchEndBlock: bigint,
    withdrawals: Withdrawal[],
    rustResult: NativeBatchMerkleResult,
    phase: 'batch-submit' | 'snapshot-drain'
  ): void {
    const jsArtifacts = this.buildJsWithdrawalMerkleArtifacts(
      batchEndBlock,
      withdrawals,
      phase,
      Date.now(),
      false
    );

    this.assertRustShadowMatch(rustResult.root.toLowerCase() === jsArtifacts.root.toLowerCase(), {
      message: 'Rust core Merkle root mismatch',
      phase,
      batchEndBlock: batchEndBlock.toString(),
      jsRoot: jsArtifacts.root,
      rustRoot: rustResult.root,
      leaves: withdrawals.length,
    });

    const sampledIndexes = this.getRustShadowProofSampleIndexes(withdrawals.length);
    for (const index of sampledIndexes) {
      const jsProof = jsArtifacts.getProof(withdrawals[index]).map((proof) => proof.toLowerCase());
      const rustProof = (rustResult.proofs[index]?.proof || []).map((proof) =>
        proof.toLowerCase()
      );

      this.assertRustShadowMatch(JSON.stringify(jsProof) === JSON.stringify(rustProof), {
        message: 'Rust core Merkle proof mismatch',
        phase,
        batchEndBlock: batchEndBlock.toString(),
        withdrawalId: withdrawals[index].withdrawalId,
        index,
        jsProof,
        rustProof,
      });
    }

    logger.info('Rust core shadow Merkle verification passed', {
      phase,
      batchEndBlock: batchEndBlock.toString(),
      leaves: withdrawals.length,
      sampledProofs: sampledIndexes.length,
    });
  }

  private buildAndValidateBatchWireArtifact(input: {
    batchNumber: bigint;
    startBlock: bigint;
    endBlock: bigint;
    preStateRoot: string;
    postStateRoot: string;
    merkleRoot: string;
    blockTimestamp: number;
    transactionHashes: readonly string[];
    withdrawals: Withdrawal[];
    phase: 'batch-submit' | 'snapshot-drain';
  }): BatchWireArtifact {
    if (!this.nativeCore?.encodeBatch || !this.nativeCore?.validateBatch) {
      if (BATCH_WIRE_INTEGRITY_REQUIRED) {
        throw new Error('Batch wire integrity requires Rust batch codec, but native core is unavailable');
      }

      const transactionsRoot = this.computeTransactionsRootFromHashes(input.transactionHashes);
      return {
        encodedHash: ethers.ZeroHash,
        encodedSize: estimateBatchWireBytes(
          input.transactionHashes.length,
          input.transactionHashes.length * 32,
          input.withdrawals.length
        ),
        txCount: input.transactionHashes.length,
        withdrawalCount: input.withdrawals.length,
        transactionsRoot,
        compression: null,
        source: 'js-fallback',
      };
    }

    const startedAt = Date.now();

    try {
      if (input.transactionHashes.length === 0 && input.withdrawals.length === 0) {
        const transactionsRoot = this.computeTransactionsRootFromHashes(input.transactionHashes);
        logger.info('Rust core batch wire integrity skipped empty structural batch', {
          phase: input.phase,
          batchEndBlock: input.endBlock.toString(),
          transactionsRoot,
          withdrawalsRoot: input.merkleRoot,
        });
        return {
          encodedHash: ethers.ZeroHash,
          encodedSize: estimateBatchWireBytes(0, 0, 0),
          txCount: 0,
          withdrawalCount: 0,
          transactionsRoot,
          compression: null,
          source: 'skipped-empty',
        };
      }

      const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
      if (input.batchNumber > maxSafe || input.startBlock > maxSafe || input.endBlock > maxSafe) {
        throw new Error('Batch codec cannot safely convert bigint fields to JS numbers');
      }

      const transactionsRoot = this.computeTransactionsRootFromHashes(input.transactionHashes);
      const transactionBuffers = input.transactionHashes.map((hash) =>
        Buffer.from(hash.replace(/^0x/, ''), 'hex')
      );

      const encoded = this.nativeCore.encodeBatch(
        {
          batchNumber: Number(input.batchNumber),
          l2StartBlock: Number(input.startBlock),
          l2EndBlock: Number(input.endBlock),
          timestamp: input.blockTimestamp,
          // The current L2 engine path does not expose state roots here yet.
          // Use the end-block commitment as a non-zero structural placeholder.
          preStateRoot: input.preStateRoot,
          postStateRoot: input.postStateRoot,
          transactionsRoot,
          withdrawalsRoot: input.merkleRoot,
        },
        transactionBuffers,
        input.withdrawals.map((withdrawal) => ({
          withdrawalId: withdrawal.withdrawalId,
          tokenAddress: withdrawal.tokenAddress,
          recipient: withdrawal.recipient,
          amount: withdrawal.amount,
        }))
      );

      const validation = this.nativeCore.validateBatch(encoded.data);
      if (!validation.valid) {
        throw new Error(`Rust core batch codec validation failed: ${validation.errors.join('; ')}`);
      }

      const compression = this.compressRustBatchForMetrics(encoded.data);

      logger.info('Rust core batch wire integrity verification passed', {
        phase: input.phase,
        batchEndBlock: input.endBlock.toString(),
        transactionsRoot,
        withdrawalsRoot: input.merkleRoot,
        codecBatchHash: encoded.hash,
        codecSize: encoded.size,
        txCount: encoded.txCount,
        withdrawalCount: encoded.withdrawalCount,
        compression,
        durationMs: Date.now() - startedAt,
      });

      return {
        encodedHash: encoded.hash,
        encodedSize: encoded.size,
        txCount: encoded.txCount,
        withdrawalCount: encoded.withdrawalCount,
        transactionsRoot,
        compression,
        source: 'rust',
        encodedData: encoded.data,
      };
    } catch (error: any) {
      logger.error('Rust core batch wire integrity verification failed', {
        phase: input.phase,
        batchEndBlock: input.endBlock.toString(),
        error: error?.message || String(error),
      });

      if (BATCH_WIRE_INTEGRITY_REQUIRED || TEQOIN_CORE_BATCH_CODEC_FAIL_ON_MISMATCH) {
        throw error;
      }

      return {
        encodedHash: ethers.ZeroHash,
        encodedSize: 0,
        txCount: input.transactionHashes.length,
        withdrawalCount: input.withdrawals.length,
        transactionsRoot: this.computeTransactionsRootFromHashes(input.transactionHashes),
        compression: null,
        source: 'js-fallback',
      };
    }
  }

  private computeTransactionsRootFromHashes(transactionHashes: readonly string[]): string {
    if (transactionHashes.length === 0) {
      return ethers.keccak256(new Uint8Array());
    }

    const leaves = transactionHashes.map((hash) => {
      if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) {
        throw new Error(`Invalid transaction hash for batch wire root: ${hash}`);
      }
      return Buffer.from(ethers.keccak256(Buffer.from(hash.slice(2), 'hex')).slice(2), 'hex');
    });

    const tree = new MerkleTree(leaves, ethers.keccak256, { sortPairs: true });
    return tree.getHexRoot();
  }

  private compressRustBatchForMetrics(encodedBatch: Buffer): BatchCompressionArtifact | null {
    const compressor = this.nativeCore?.compressBest ?? this.nativeCore?.compressBrotli;
    if (!compressor) {
      return null;
    }

    const compressed = compressor(encodedBatch);
    return {
      data: compressed.data,
      algorithm: compressed.algorithm,
      rawSize: compressed.rawSize,
      compressedSize: compressed.compressedSize,
      ratio: compressed.ratio,
      savedBytes: compressed.rawSize - compressed.compressedSize,
    };
  }

  private getRustShadowProofSampleIndexes(leafCount: number): number[] {
    if (leafCount <= TEQOIN_CORE_PROOF_SAMPLE_COUNT) {
      return Array.from({ length: leafCount }, (_, index) => index);
    }

    const indexes = new Set<number>([0, Math.floor(leafCount / 2), leafCount - 1]);
    const step = Math.max(1, Math.floor(leafCount / TEQOIN_CORE_PROOF_SAMPLE_COUNT));

    for (
      let index = 0;
      index < leafCount && indexes.size < TEQOIN_CORE_PROOF_SAMPLE_COUNT;
      index += step
    ) {
      indexes.add(index);
    }

    return Array.from(indexes).sort((a, b) => a - b);
  }

  private assertRustShadowMatch(
    condition: boolean,
    context: { message: string } & Record<string, unknown>
  ): void {
    if (condition) {
      return;
    }

    logger.error(context.message, context);
    throw new Error(context.message);
  }

  /**
   * Queue withdrawal on L1 with Merkle proof
   */
  private async queueWithdrawalOnL1(
    withdrawal: Withdrawal,
    merkleArtifacts: WithdrawalMerkleArtifacts
  ): Promise<void> {
    try {
      const queueRelayer = this.getNextQueueRelayer();
      if (await this.hasPendingL1SignerTransactions(queueRelayer, 'withdrawal queue')) {
        return;
      }

      // Generate Merkle proof
      const proof = merkleArtifacts.getProof(withdrawal);

      // Encode proof as bytes (ABI encode bytes32[] array)
      const encodedProof = ethers.AbiCoder.defaultAbiCoder().encode(
        ['bytes32[]'],
        [proof]
      );

      logService('BATCH-SUBMITTER', `Queueing withdrawal ${withdrawal.withdrawalId.slice(0, 10)}...`);

      const attempts = parseInt(process.env.RETRY_ATTEMPTS || '3');
      const baseDelayMs = parseInt(process.env.RETRY_DELAY || '5000');
      let tx: ethers.ContractTransactionResponse | null = null;

      for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
          await queueRelayer.bridgeFacet.queueWithdrawal.staticCall(
            withdrawal.withdrawalId,
            withdrawal.tokenAddress,
            withdrawal.recipient,
            withdrawal.amount,
            encodedProof
          );

          tx = await runWithL1SendLock(queueRelayer.key, async () => {
            return await queueRelayer.bridgeFacet.queueWithdrawal(
              withdrawal.withdrawalId,
              withdrawal.tokenAddress,
              withdrawal.recipient,
              withdrawal.amount,
              encodedProof,
              await this.getL1FeeOverrides()
            );
          });
          break;
        } catch (error: any) {
          const message = error?.message || String(error);
          if (message.includes('BridgeFacet: Already queued')) {
            await this.reconcileQueuedWithdrawalState(withdrawal, encodedProof, undefined, queueRelayer);
            logService('BATCH-SUBMITTER', 'Withdrawal already queued on L1, synced local state', {
              withdrawalId: withdrawal.withdrawalId.slice(0, 10),
            });
            return;
          }

          if (isRecoverableL1NonceError(error)) {
            const pendingNonce = await recoverSharedL1SignerNonce(queueRelayer.key);
            logger.warn('Recovered shared L1 signer nonce after queue withdrawal conflict', {
              withdrawalId: withdrawal.withdrawalId,
              relayer: queueRelayer.address,
              pendingNonce,
              error: message,
            });
          }

          if (attempt === attempts) {
            throw error;
          }

          const waitMs = baseDelayMs * Math.pow(2, attempt - 1);
          logger.warn(`Retry attempt ${attempt}/${attempts} after ${waitMs}ms`, {
            error: message,
            withdrawalId: withdrawal.withdrawalId,
          });
          await sleep(waitMs);
        }
      }

      if (!tx) {
        throw new Error('Queue withdrawal transaction failed before submission');
      }

      logService('BATCH-SUBMITTER', `Withdrawal queue tx sent`, { hash: tx.hash });

      const receipt = await this.waitForL1Receipt(
        tx.hash,
        1,
        `queue withdrawal ${withdrawal.withdrawalId}`
      );

      if (receipt && receipt.status === 1) {
        // Mark as queued in database
        await markWithdrawalQueued(
          withdrawal.withdrawalId,
          tx.hash,
          await this.getReceiptTimestamp(receipt.blockNumber)
        );

        logService('BATCH-SUBMITTER', `Withdrawal queued successfully`, {
          withdrawalId: withdrawal.withdrawalId.slice(0, 10),
          txHash: tx.hash,
        });
      } else if (!receipt) {
        await recoverSharedL1SignerNonce(queueRelayer.key);
        logService('BATCH-SUBMITTER', 'Withdrawal queue receipt timed out; will reconcile on next pass', {
          withdrawalId: withdrawal.withdrawalId.slice(0, 10),
          txHash: tx.hash,
          relayer: queueRelayer.address,
        });
        return;
      } else {
        const reconciled = await this.reconcileQueuedWithdrawalState(
          withdrawal,
          encodedProof,
          tx.hash,
          queueRelayer
        );

        if (reconciled) {
          return;
        }

        throw new Error('Queue withdrawal transaction failed');
      }

    } catch (error: any) {
      logger.error('Failed to queue withdrawal on L1', {
        withdrawalId: withdrawal.withdrawalId,
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Stop batch submission
   */
  async stop(): Promise<void> {
    logService('BATCH-SUBMITTER', 'Stopping...');

    this.isRunning = false;

    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }

    logService('BATCH-SUBMITTER', 'Stopped');
  }

  /**
   * Check if service is running
   */
  isActive(): boolean {
    return this.isRunning;
  }

  private async drainLatestSubmittedBatchSnapshot(latestSubmittedBlock: bigint): Promise<boolean> {
    if (latestSubmittedBlock <= 0n) {
      return false;
    }

    const currentL2Block = await this.l2Provider!.getBlockNumber();
    const catchUpLagBlocks = BigInt(currentL2Block) - latestSubmittedBlock;
    if (
      BATCH_CATCHUP_SKIP_WITHDRAWAL_QUEUE_BLOCKS > 0 &&
      catchUpLagBlocks > BigInt(BATCH_CATCHUP_SKIP_WITHDRAWAL_QUEUE_BLOCKS)
    ) {
      logBatch(latestSubmittedBlock, 'Skipping persisted withdrawal snapshot drain while batch submitter catches up', {
        l2Head: currentL2Block,
        catchUpLagBlocks: catchUpLagBlocks.toString(),
        skipThresholdBlocks: BATCH_CATCHUP_SKIP_WITHDRAWAL_QUEUE_BLOCKS,
      });
      return false;
    }

    const batchNumber = latestSubmittedBlock / BigInt(this.config.batch.size);
    const pendingSnapshotWithdrawals = await getUnqueuedBatchWithdrawalSnapshot(batchNumber);

    if (pendingSnapshotWithdrawals.length === 0) {
      return false;
    }

    const fullSnapshot = await getBatchWithdrawalSnapshot(batchNumber);
    if (fullSnapshot.length === 0) {
      logger.warn('Latest batch has unqueued withdrawals but no snapshot rows; waiting for next root refresh', {
        batchNumber: batchNumber.toString(),
        latestSubmittedBlock: latestSubmittedBlock.toString(),
      });
      return false;
    }

    let merkleArtifacts = await this.buildWithdrawalMerkleArtifacts(
      latestSubmittedBlock,
      fullSnapshot,
      'snapshot-drain'
    );
    let snapshotRoot = merkleArtifacts.root;

    const onChainRoot = await this.getOnChainWithdrawalRoot(batchNumber, latestSubmittedBlock);

    if (snapshotRoot.toLowerCase() !== onChainRoot.toLowerCase()) {
      const legacyArtifacts = this.buildLegacyJsWithdrawalMerkleArtifacts(
        latestSubmittedBlock,
        fullSnapshot,
        'snapshot-drain'
      );

      if (legacyArtifacts.root.toLowerCase() !== onChainRoot.toLowerCase()) {
        logger.warn('Latest batch snapshot root does not match L1; waiting for next root refresh', {
          batchNumber: batchNumber.toString(),
          latestSubmittedBlock: latestSubmittedBlock.toString(),
          snapshotRoot,
          legacySnapshotRoot: legacyArtifacts.root,
          onChainRoot,
          expectedRootSource: 'withdrawalsRoot',
          pendingSnapshotWithdrawals: pendingSnapshotWithdrawals.length,
        });
        return false;
      }

      merkleArtifacts = legacyArtifacts;
      snapshotRoot = legacyArtifacts.root;
    }

    const selectedPending = this.limitWithdrawalQueuePass(
      this.selectFairWithdrawalBatch(pendingSnapshotWithdrawals)
    );

    logBatch(latestSubmittedBlock, `Draining ${selectedPending.length}/${pendingSnapshotWithdrawals.length} queued-proof withdrawal(s) from persisted snapshot`, {
      batchNumber: batchNumber.toString(),
      snapshotLeaves: fullSnapshot.length,
      stateRoot: snapshotRoot,
      maxPerSender: WITHDRAWAL_MAX_PER_SENDER_PER_BATCH,
      maxPerBatch: WITHDRAWAL_MAX_PER_BATCH,
    });

    await this.queueWithdrawalsForTree(latestSubmittedBlock, selectedPending, merkleArtifacts);
    // Do not block batch advancement on spam-heavy leftovers. Any unqueued
    // withdrawals remain queued=false and can be fairly selected into the next root.
    return false;
  }

  private async getOnChainWithdrawalRoot(batchNumber: bigint, latestSubmittedBlock: bigint): Promise<string> {
    try {
      const root = await this.sequencerFacet!.getBatchWithdrawalRoot(batchNumber) as string;
      if (root && root !== ethers.ZeroHash) {
        return root;
      }
    } catch (error: any) {
      logger.warn('Unable to read V3 withdrawal root; falling back to state commitment/getBatch', {
        batchNumber: batchNumber.toString(),
        error: error?.message || String(error),
      });
    }

    try {
      const commitment = await this.sequencerFacet!.getStateCommitment(batchNumber) as [
        bigint,
        bigint,
        string,
        string,
        string,
        string,
        bigint,
        string,
        boolean
      ];
      const withdrawalsRoot = commitment[5];
      const exists = commitment[8];
      if (exists && withdrawalsRoot && withdrawalsRoot !== ethers.ZeroHash) {
        return withdrawalsRoot;
      }
    } catch (error: any) {
      logger.warn('Unable to read V3 state commitment withdrawal root; falling back to legacy getBatch', {
        batchNumber: batchNumber.toString(),
        error: error?.message || String(error),
      });
    }

    const [legacyStateRoot] = await this.sequencerFacet!.getBatch(latestSubmittedBlock) as [
      string,
      string,
      bigint,
      bigint,
      string
    ];
    return legacyStateRoot;
  }

  private selectFairWithdrawalBatch(withdrawals: Withdrawal[]): Withdrawal[] {
    const selected: Withdrawal[] = [];
    const selectedBySender = new Map<string, number>();

    for (const withdrawal of withdrawals) {
      if (selected.length >= WITHDRAWAL_MAX_PER_BATCH) {
        break;
      }

      const sender = withdrawal.sender.toLowerCase();
      if (this.quarantinedWithdrawalSenders.has(sender)) {
        continue;
      }
      const senderCount = selectedBySender.get(sender) || 0;
      if (senderCount >= WITHDRAWAL_MAX_PER_SENDER_PER_BATCH) {
        continue;
      }

      selected.push(withdrawal);
      selectedBySender.set(sender, senderCount + 1);
    }

    return selected;
  }

  private limitWithdrawalQueuePass(withdrawals: Withdrawal[]): Withdrawal[] {
    if (WITHDRAWAL_QUEUE_PER_PASS === 0 || withdrawals.length <= WITHDRAWAL_QUEUE_PER_PASS) {
      return withdrawals;
    }

    return withdrawals.slice(0, WITHDRAWAL_QUEUE_PER_PASS);
  }

  private async buildSmartBatchPlan(
    lastSubmitted: bigint,
    currentBlock: bigint
  ): Promise<SmartBatchBuildResult | null> {
    const batchSize = BigInt(this.config.batch.size);
    const normalEnd = lastSubmitted + batchSize;
    if (currentBlock < normalEnd) {
      return null;
    }

    const configuredMaxStep = BATCH_CATCHUP_MAX_BLOCK_STEP > 0
      ? BigInt(BATCH_CATCHUP_MAX_BLOCK_STEP)
      : batchSize;
    const maxStep = configuredMaxStep < batchSize ? batchSize : configuredMaxStep;
    const maxEnd = this.roundDownToBatchBoundary(
      lastSubmitted + (maxStep < currentBlock - lastSubmitted ? maxStep : currentBlock - lastSubmitted),
      batchSize
    );

    const planEnd = maxEnd < normalEnd ? normalEnd : maxEnd;
    const blocks = await this.fetchL2Blocks(lastSubmitted + 1n, planEnd);
    const prefixTxCounts = new Map<bigint, number>();
    let cumulativeTxCount = 0;
    for (const block of blocks) {
      cumulativeTxCount += block.transactions.length;
      prefixTxCounts.set(BigInt(block.number), cumulativeTxCount);
    }

    const normalUrgentCandidates = await getUnqueuedWithdrawalsUpToBlock(
      normalEnd,
      Math.max(1, SMART_BATCH_URGENT_WITHDRAWAL_THRESHOLD || 1),
      0,
      WITHDRAWAL_PRIORITY_IDS
    );

    const latestFee = await this.l1Provider!.getFeeData();
    const cheapGasMaxFeeWei = SMART_BATCH_CHEAP_GAS_MAX_FEE_GWEI
      ? ethers.parseUnits(SMART_BATCH_CHEAP_GAS_MAX_FEE_GWEI, 'gwei')
      : undefined;
    const currentMaxFeeWei = latestFee.maxFeePerGas ?? latestFee.gasPrice ?? undefined;

    const candidates: BatchBoundaryCandidate[] = [];
    for (let end = normalEnd; end <= planEnd; end += batchSize) {
      const txCount = prefixTxCounts.get(end) || cumulativeTxCount;
      candidates.push({
        endBlock: end,
        txCount,
        txBytes: txCount * 32,
        withdrawalCount: WITHDRAWAL_MAX_PER_BATCH,
        l1MaxFeePerGasWei: currentMaxFeeWei,
      });
    }

    const plan = chooseSmartBatchPlan({
      lastSubmittedBlock: lastSubmitted,
      currentBlock,
      batchSize,
      maxBlockStep: maxStep,
      maxTxCount: SMART_BATCH_MAX_TX_COUNT,
      maxEncodedBytes: SMART_BATCH_MAX_WIRE_BYTES,
      maxDelayBlocks: SMART_BATCH_MAX_DELAY_BLOCKS > 0 ? BigInt(SMART_BATCH_MAX_DELAY_BLOCKS) : maxStep,
      urgentWithdrawalCount: normalUrgentCandidates.length,
      urgentWithdrawalThreshold: SMART_BATCH_URGENT_WITHDRAWAL_THRESHOLD,
      cheapGasMaxFeeWei,
      candidates,
    });

    logService('BATCH-SUBMITTER', 'Smart batch plan selected', {
      startBlock: plan.startBlock.toString(),
      endBlock: plan.endBlock.toString(),
      batchNumber: plan.batchNumber.toString(),
      reason: plan.reason,
      txCount: plan.txCount,
      estimatedEncodedBytes: plan.estimatedEncodedBytes,
      candidateCount: candidates.length,
      urgentWithdrawalCount: normalUrgentCandidates.length,
      maxTxCount: SMART_BATCH_MAX_TX_COUNT,
      maxWireBytes: SMART_BATCH_MAX_WIRE_BYTES,
      maxStep: maxStep.toString(),
    });

    const minimumBoundaryOverLimit =
      plan.endBlock === normalEnd
      && (plan.txCount > SMART_BATCH_MAX_TX_COUNT
        || plan.estimatedEncodedBytes > SMART_BATCH_MAX_WIRE_BYTES);

    if (minimumBoundaryOverLimit) {
      logger.warn('Minimum 100-block batch boundary exceeds configured smart sizing limits', {
        startBlock: plan.startBlock.toString(),
        endBlock: plan.endBlock.toString(),
        batchNumber: plan.batchNumber.toString(),
        txCount: plan.txCount,
        maxTxCount: SMART_BATCH_MAX_TX_COUNT,
        estimatedEncodedBytes: plan.estimatedEncodedBytes,
        maxWireBytes: SMART_BATCH_MAX_WIRE_BYTES,
        reason: plan.reason,
        note: 'L1 currently requires 100-block boundaries; this is an alert, not a submit blocker.',
      });
    }

    return { plan, fetchedBlocks: blocks };
  }

  private roundDownToBatchBoundary(blockNumber: bigint, batchSize: bigint): bigint {
    return blockNumber - (blockNumber % batchSize);
  }

  private buildBatchBlockData(
    startBlock: bigint,
    endBlock: bigint,
    fetchedBlocks: Array<ethers.Block & { transactions: string[] }>
  ): BatchBlockData {
    const blocks = fetchedBlocks.filter((block) => {
      const blockNumber = BigInt(block.number);
      return blockNumber >= startBlock && blockNumber <= endBlock;
    });
    const transactionHashes = blocks.flatMap((block) => block.transactions);
    const lastBlock = blocks[blocks.length - 1];

    if (!lastBlock) {
      throw new Error(`No L2 blocks returned for batch range ${startBlock}-${endBlock}`);
    }

    return {
      blockHashes: blocks.map((block) => block.hash || ethers.ZeroHash),
      transactionHashes,
      transactionBytes: transactionHashes.length * 32,
      timestamp: lastBlock.timestamp || Math.floor(Date.now() / 1000),
      endBlockHash: lastBlock.hash || ethers.ZeroHash,
      preStateRoot: ethers.ZeroHash,
      postStateRoot: ethers.ZeroHash,
    };
  }

  private async fetchBatchStateRoots(
    startBlock: bigint,
    endBlock: bigint
  ): Promise<{ preStateRoot: string; postStateRoot: string }> {
    if (startBlock === 0n) {
      throw new Error('Cannot build fraud-proof state commitment for batch starting at genesis block');
    }

    const preBlock = await this.fetchRawL2Block(startBlock - 1n);
    const postBlock = await this.fetchRawL2Block(endBlock);

    const preStateRoot = preBlock?.stateRoot;
    const postStateRoot = postBlock?.stateRoot;

    if (!this.isBytes32(preStateRoot) || !this.isBytes32(postStateRoot)) {
      throw new Error(`L2 RPC did not return canonical state roots for batch ${startBlock}-${endBlock}`);
    }

    return { preStateRoot, postStateRoot };
  }

  private async fetchRawL2Block(blockNumber: bigint): Promise<any> {
    if (blockNumber > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`L2 block ${blockNumber.toString()} exceeds safe JS number range`);
    }
    return this.l2Provider!.send('eth_getBlockByNumber', [
      ethers.toBeHex(blockNumber),
      false,
    ]);
  }

  private isBytes32(value: unknown): value is string {
    return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);
  }

  private async fetchL2Blocks(
    startBlock: bigint,
    endBlock: bigint
  ): Promise<Array<ethers.Block & { transactions: string[] }>> {
    const blockNumbers: number[] = [];
    for (let block = startBlock; block <= endBlock; block += 1n) {
      if (block > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`L2 block ${block.toString()} exceeds safe JS number range`);
      }
      blockNumbers.push(Number(block));
    }

    const concurrency = Math.max(1, parseInt(process.env.SMART_BATCH_BLOCK_FETCH_CONCURRENCY || '25', 10));
    const blocks: Array<ethers.Block & { transactions: string[] }> = [];

    for (let start = 0; start < blockNumbers.length; start += concurrency) {
      const chunk = blockNumbers.slice(start, start + concurrency);
      const fetched = await Promise.all(chunk.map((blockNumber) => this.l2Provider!.getBlock(blockNumber)));
      for (const block of fetched) {
        if (!block) {
          throw new Error(`Missing L2 block while building batch plan`);
        }
        blocks.push(block as ethers.Block & { transactions: string[] });
      }
    }

    return blocks.sort((a, b) => a.number - b.number);
  }

  private async queueWithdrawalsForTree(
    batchEndBlock: bigint,
    withdrawals: Withdrawal[],
    merkleArtifacts: WithdrawalMerkleArtifacts
  ): Promise<void> {
    logBatch(batchEndBlock, `Queueing ${withdrawals.length} withdrawals on L1 with V3 batch queue...`, {
      merkleSource: merkleArtifacts.source,
      merkleRoot: merkleArtifacts.root,
      leafCount: merkleArtifacts.leafCount,
    });

    if (withdrawals.length === 0) {
      return;
    }

    const batchNumber = batchEndBlock / BigInt(this.config.batch.size);
    const maxBatchSize = WITHDRAWAL_QUEUE_CHUNK_SIZE;

    for (let start = 0; start < withdrawals.length; start += maxBatchSize) {
      const chunk = withdrawals.slice(start, start + maxBatchSize);
      await this.queueWithdrawalBatchOnL1(batchNumber, chunk, merkleArtifacts);
    }
  }

  private async queueWithdrawalBatchOnL1(
    batchNumber: bigint,
    withdrawals: Withdrawal[],
    merkleArtifacts: WithdrawalMerkleArtifacts
  ): Promise<void> {
    const queueRelayer = this.getNextQueueRelayer();
    if (await this.hasPendingL1SignerTransactions(queueRelayer, 'withdrawal queue batch')) {
      return;
    }

    const withdrawalIds = withdrawals.map((withdrawal) => withdrawal.withdrawalId);
    const tokens = withdrawals.map((withdrawal) => withdrawal.tokenAddress);
    const recipients = withdrawals.map((withdrawal) => withdrawal.recipient);
    const amounts = withdrawals.map((withdrawal) => withdrawal.amount);
    const proofs = withdrawals.map((withdrawal) => merkleArtifacts.getProof(withdrawal));

    logService('BATCH-SUBMITTER', 'Queueing withdrawal batch on L1', {
      batchNumber: batchNumber.toString(),
      count: withdrawals.length,
      relayer: queueRelayer.address,
      chunkSize: WITHDRAWAL_QUEUE_CHUNK_SIZE,
    });

    const attempts = parseInt(process.env.RETRY_ATTEMPTS || '3');
    const baseDelayMs = parseInt(process.env.RETRY_DELAY || '5000');
    let tx: ethers.ContractTransactionResponse | null = null;

    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        await queueRelayer.bridgeFacet.queueWithdrawalBatch.staticCall(
          batchNumber,
          withdrawalIds,
          tokens,
          recipients,
          amounts,
          proofs
        );

        tx = await runWithL1SendLock(queueRelayer.key, async () => {
          const feeOverrides = await this.getL1FeeOverrides();
          const gasLimit = await this.estimateWithdrawalQueueGasLimit(
            queueRelayer,
            batchNumber,
            withdrawalIds,
            tokens,
            recipients,
            amounts,
            proofs,
            feeOverrides
          );
          return await queueRelayer.bridgeFacet.queueWithdrawalBatch(
            batchNumber,
            withdrawalIds,
            tokens,
            recipients,
            amounts,
            proofs,
            {
              ...feeOverrides,
              gasLimit,
            }
          );
        });
        break;
      } catch (error: any) {
        const message = this.formatL1QueueError(error);
        if (isRecoverableL1NonceError(error)) {
          const pendingNonce = await recoverSharedL1SignerNonce(queueRelayer.key);
          logger.warn('Recovered shared L1 signer nonce after queue withdrawal batch conflict', {
            batchNumber: batchNumber.toString(),
            relayer: queueRelayer.address,
            pendingNonce,
            error: message,
          });
        }

        if (attempt === attempts) {
          throw error;
        }

        const waitMs = baseDelayMs * Math.pow(2, attempt - 1);
        logger.warn(`Retry queueWithdrawalBatch attempt ${attempt}/${attempts} after ${waitMs}ms`, {
          error: message,
          batchNumber: batchNumber.toString(),
          withdrawalCount: withdrawals.length,
        });
        await sleep(waitMs);
      }
    }

    if (!tx) {
      throw new Error('Queue withdrawal batch transaction failed before submission');
    }

    logService('BATCH-SUBMITTER', 'Withdrawal batch queue tx sent', {
      hash: tx.hash,
      batchNumber: batchNumber.toString(),
      count: withdrawals.length,
    });

    const receipt = await this.waitForL1Receipt(
      tx.hash,
      1,
      `queue withdrawal batch ${batchNumber.toString()}`
    );

    if (!receipt) {
      await recoverSharedL1SignerNonce(queueRelayer.key);
      logService('BATCH-SUBMITTER', 'Withdrawal batch queue receipt timed out; will reconcile on next pass', {
        txHash: tx.hash,
        batchNumber: batchNumber.toString(),
        relayer: queueRelayer.address,
      });
      return;
    }

    if (receipt.status !== 1) {
      throw new Error('Queue withdrawal batch transaction failed');
    }

    const queueEvents = this.extractWithdrawalQueueReceiptEvents(receipt);
    const queuedAt = await this.getReceiptTimestamp(receipt.blockNumber);

    for (const event of queueEvents.queued) {
      await markWithdrawalQueued(event.withdrawalId, tx.hash, queuedAt);
    }

    const queuedIds = new Set(queueEvents.queued.map((event) => event.withdrawalId.toLowerCase()));
    const missingConfirmations = withdrawals.filter(
      (withdrawal) => !queuedIds.has(withdrawal.withdrawalId.toLowerCase())
    );

    if (missingConfirmations.length > 0) {
      await this.reconcileBatchQueuedWithdrawals(missingConfirmations, tx.hash, queuedAt, queueRelayer);
    }

    logService('BATCH-SUBMITTER', 'Withdrawal batch queued successfully', {
      batchNumber: batchNumber.toString(),
      txHash: tx.hash,
      attempted: withdrawals.length,
      queued: queueEvents.queued.length,
      skipped: queueEvents.skipped.length,
      skippedReasons: queueEvents.skipped,
    });
  }

  private formatL1QueueError(error: any): string {
    const message = error?.shortMessage || error?.reason || error?.message || String(error);
    return message.length > 1000 ? `${message.slice(0, 1000)}... [truncated]` : message;
  }

  private async estimateWithdrawalQueueGasLimit(
    queueRelayer: L1Relayer,
    batchNumber: bigint,
    withdrawalIds: string[],
    tokens: string[],
    recipients: string[],
    amounts: string[],
    proofs: string[][],
    feeOverrides: ethers.TransactionRequest
  ): Promise<bigint> {
    const fallbackGasLimit =
      WITHDRAWAL_QUEUE_BATCH_BASE_GAS + (WITHDRAWAL_QUEUE_BATCH_PER_ITEM_GAS * BigInt(withdrawalIds.length));

    try {
      const estimatedGas = await queueRelayer.bridgeFacet.queueWithdrawalBatch.estimateGas(
        batchNumber,
        withdrawalIds,
        tokens,
        recipients,
        amounts,
        proofs,
        feeOverrides
      );
      const paddedGasLimit = (estimatedGas * WITHDRAWAL_QUEUE_GAS_SAFETY_BPS) / 10000n;
      const gasLimit = paddedGasLimit > fallbackGasLimit ? paddedGasLimit : fallbackGasLimit;

      logService('BATCH-SUBMITTER', 'Estimated withdrawal batch queue gas', {
        batchNumber: batchNumber.toString(),
        count: withdrawalIds.length,
        estimatedGas: estimatedGas.toString(),
        gasLimit: gasLimit.toString(),
        fallbackGasLimit: fallbackGasLimit.toString(),
        safetyBps: WITHDRAWAL_QUEUE_GAS_SAFETY_BPS.toString(),
      });

      return gasLimit;
    } catch (error: any) {
      logger.warn('Failed to estimate withdrawal batch queue gas; using conservative fallback', {
        batchNumber: batchNumber.toString(),
        count: withdrawalIds.length,
        fallbackGasLimit: fallbackGasLimit.toString(),
        error: error?.message || String(error),
      });
      return fallbackGasLimit;
    }
  }

  private extractWithdrawalQueueReceiptEvents(receipt: ethers.TransactionReceipt): {
    queued: Array<{ withdrawalId: string }>;
    skipped: Array<{ withdrawalId: string; reason: string }>;
  } {
    const queued: Array<{ withdrawalId: string }> = [];
    const skipped: Array<{ withdrawalId: string; reason: string }> = [];
    const seen = new Set<string>();

    for (const log of receipt.logs) {
      try {
        if (log.address.toLowerCase() !== this.config.l1.diamondAddress.toLowerCase()) {
          continue;
        }
        const parsed = this.queueRelayers[0]?.bridgeFacet.interface.parseLog({
          topics: [...log.topics],
          data: log.data,
        });
        if (!parsed) {
          continue;
        }

        if (parsed.name === 'WithdrawalQueued' || parsed.name === 'WithdrawalQueuedV3') {
          const withdrawalId = String(parsed.args.withdrawalId).toLowerCase();
          if (!seen.has(withdrawalId)) {
            seen.add(withdrawalId);
            queued.push({ withdrawalId });
          }
          continue;
        }

        if (parsed.name === 'WithdrawalSkipped') {
          skipped.push({
            withdrawalId: String(parsed.args.withdrawalId).toLowerCase(),
            reason: String(parsed.args.reason),
          });
        }
      } catch {
        // Ignore non-bridge or unknown logs.
      }
    }

    return { queued, skipped };
  }

  private async reconcileBatchQueuedWithdrawals(
    withdrawals: Withdrawal[],
    txHash: string,
    queuedAt: Date | undefined,
    queueRelayer: L1Relayer
  ): Promise<void> {
    for (const withdrawal of withdrawals) {
      try {
        const status = await queueRelayer.bridgeFacet.getWithdrawalStatus(withdrawal.withdrawalId);
        const queued = Boolean(status?.queued ?? status?.[0]);
        if (queued) {
          await markWithdrawalQueued(withdrawal.withdrawalId, txHash, queuedAt);
          logService('BATCH-SUBMITTER', 'Reconciled queued withdrawal from on-chain status', {
            withdrawalId: withdrawal.withdrawalId.slice(0, 10),
            txHash,
          });
        }
      } catch (error) {
        logger.warn('Failed to reconcile withdrawal after batch queue receipt', {
          withdrawalId: withdrawal.withdrawalId,
          txHash,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * Reconcile already-submitted L1 batches back into the local DB.
   * This keeps observability/state consistent after long queue drains or restarts.
   */
  private async syncSubmittedBatchesFromL1(): Promise<void> {
    const onChainLatest = BigInt(await this.sequencerFacet!.getLatestL2Block());
    const localLatest = await getLastSubmittedBlock();

    if (onChainLatest <= localLatest) {
      return;
    }

    for (
      let batchEnd = localLatest + BigInt(this.config.batch.size);
      batchEnd <= onChainLatest;
      batchEnd += BigInt(this.config.batch.size)
    ) {
      const batchNumber = batchEnd / BigInt(this.config.batch.size);
      const startBlock = batchEnd - BigInt(this.config.batch.size) + 1n;

      const batchDetails = await this.sequencerFacet!.getBatch(batchEnd);
      const [stateRoot, transactionsRoot, l1BlockNumber] = batchDetails as [
        string,
        string,
        bigint,
        bigint,
        string
      ];

      let l1TxHash = '';
      try {
        const filter = this.sequencerFacet!.filters.BatchSubmitted(batchEnd);
        const fromBlock = l1BlockNumber > 0n ? Number(l1BlockNumber) : 'earliest';
        const toBlock = l1BlockNumber > 0n ? Number(l1BlockNumber) : 'latest';
        const logs = await this.sequencerFacet!.queryFilter(filter, fromBlock, toBlock);
        if (logs.length > 0) {
          l1TxHash = logs[logs.length - 1].transactionHash;
        }
      } catch (error) {
        logger.warn('Failed to fetch batch submission log while reconciling batch', {
          batchEnd: batchEnd.toString(),
          error: error instanceof Error ? error.message : String(error),
        });
      }

      await saveBatch({
        batchNumber,
        l2StartBlock: startBlock,
        l2EndBlock: batchEnd,
        stateRoot,
        transactionsRoot,
        submitted: false,
      });
      await markBatchSubmitted(batchNumber, l1TxHash);

      logBatch(batchEnd, 'Reconciled submitted batch from L1 into local DB', {
        txHash: l1TxHash || 'unknown',
      });
    }
  }

  private async backfillMissingBatchTxHashes(): Promise<void> {
    const missingHashes = await getSubmittedBatchesMissingTxHash(25);

    for (const batch of missingHashes) {
      try {
        const batchDetails = await this.sequencerFacet!.getBatch(batch.l2EndBlock);
        const [, , l1BlockNumber] = batchDetails as [string, string, bigint, bigint, string];

        if (l1BlockNumber <= 0n) {
          continue;
        }

        const logs = await this.sequencerFacet!.queryFilter(
          this.sequencerFacet!.filters.BatchSubmitted(batch.l2EndBlock),
          Number(l1BlockNumber),
          Number(l1BlockNumber)
        );

        if (logs.length === 0) {
          continue;
        }

        const txHash = logs[logs.length - 1].transactionHash;
        await markBatchSubmitted(batch.batchNumber, txHash);
        logBatch(batch.l2EndBlock, 'Backfilled missing batch transaction hash', { txHash });
      } catch (error) {
        logger.warn('Failed to backfill missing batch tx hash', {
          batchNumber: batch.batchNumber.toString(),
          l2EndBlock: batch.l2EndBlock.toString(),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private scheduleCatchUp(): void {
    this.scheduleCatchUpWithDelay(0);
  }

  private scheduleCatchUpWithDelay(delayMs: number): void {
    if (!this.isRunning || this.catchUpScheduled) {
      return;
    }

    this.catchUpScheduled = true;
    setTimeout(() => {
      this.catchUpScheduled = false;
      this.submitBatch().catch((error) => {
        logger.error('Error in immediate batch catch-up run', { error });
      });
    }, delayMs);
  }

  private getBoundaryRecheckDelayMs(blocksRemaining: bigint): number {
    if (blocksRemaining <= 1n) {
      return 1000;
    }

    if (blocksRemaining <= 5n) {
      return 2000;
    }

    if (blocksRemaining <= 20n) {
      return 5000;
    }

    return 10000;
  }

  private getNextBatchBoundary(lastSubmitted: bigint, currentBlock: bigint): bigint {
    const baseStep = BigInt(this.config.batch.size);
    const availableBlocks = currentBlock - lastSubmitted;
    const normalNextBoundary = lastSubmitted + baseStep;

    if (availableBlocks < baseStep) {
      return normalNextBoundary;
    }

    const catchUpLagBlocks = currentBlock - lastSubmitted;
    if (
      BATCH_CATCHUP_MAX_BLOCK_STEP <= this.config.batch.size ||
      BATCH_CATCHUP_SKIP_WITHDRAWAL_QUEUE_BLOCKS === 0 ||
      catchUpLagBlocks <= BigInt(BATCH_CATCHUP_SKIP_WITHDRAWAL_QUEUE_BLOCKS)
    ) {
      return normalNextBoundary;
    }

    const maxStep = BigInt(BATCH_CATCHUP_MAX_BLOCK_STEP);
    const roundedMaxStep = maxStep - (maxStep % baseStep);
    const roundedAvailableStep = availableBlocks - (availableBlocks % baseStep);
    const catchUpStep = roundedMaxStep > 0n && roundedMaxStep < roundedAvailableStep
      ? roundedMaxStep
      : roundedAvailableStep;

    if (catchUpStep <= baseStep) {
      return normalNextBoundary;
    }

    return lastSubmitted + catchUpStep;
  }

  private async hasPendingL1SignerTransactions(
    relayer: L1Relayer,
    flow: string = 'batch submission'
  ): Promise<boolean> {
    const signerAddress = relayer.address;
    const [latestNonce, pendingNonce] = await Promise.all([
      this.l1Provider!.getTransactionCount(signerAddress, 'latest'),
      this.l1Provider!.getTransactionCount(signerAddress, 'pending'),
    ]);

    if (pendingNonce <= latestNonce) {
      return false;
    }

    logger.warn('Delaying L1 send while signer has pending transactions', {
      flow,
      signer: signerAddress,
      latestNonce,
      pendingNonce,
      pendingCount: pendingNonce - latestNonce,
    });
    return true;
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

  private async createRelayers(privateKeys: string[]): Promise<L1Relayer[]> {
    const relayers: L1Relayer[] = [];

    for (const privateKey of privateKeys) {
      const shared = getSharedL1Signer(this.config.l1.rpcUrl, privateKey);
      await recoverSharedL1SignerNonce(shared.key);
      const address = await shared.signer.getAddress();
      relayers.push({
        key: shared.key,
        address,
        signer: shared.signer,
        sequencerFacet: new ethers.Contract(
          this.config.l1.diamondAddress,
          SEQUENCER_FACET_ABI,
          shared.signer
        ),
        bridgeFacet: new ethers.Contract(
          this.config.l1.diamondAddress,
          BRIDGE_FACET_ABI,
          shared.signer
        ),
      });
    }

    return relayers;
  }

  private async getBatchRelayerForBlock(l2BlockNumber: bigint): Promise<L1Relayer | null> {
    const currentSequencer = String(
      await this.sequencerFacet!.getCurrentSequencer(l2BlockNumber)
    ).toLowerCase();

    return (
      this.batchRelayers.find((relayer) => relayer.address.toLowerCase() === currentSequencer) ??
      null
    );
  }

  private getNextQueueRelayer(): L1Relayer {
    if (this.queueRelayers.length === 0) {
      throw new Error('No withdrawal queue relayers configured');
    }

    const relayer = this.queueRelayers[this.queueRelayerIndex % this.queueRelayers.length];
    this.queueRelayerIndex = (this.queueRelayerIndex + 1) % this.queueRelayers.length;
    return relayer;
  }

  private async recordBatchFeeShadowAccounting(input: {
    batchNumber: bigint;
    txHash: string;
    receipt: ethers.TransactionReceipt;
    txCount: number;
    withdrawalCount: number;
    wireArtifact: BatchWireArtifact;
  }): Promise<void> {
    const gasPrice = input.receipt.gasPrice ?? 0n;
    const executionFee = input.receipt.gasUsed * gasPrice;
    const blobGasUsed = (input.receipt as any).blobGasUsed ? BigInt((input.receipt as any).blobGasUsed) : null;
    const blobGasPrice = (input.receipt as any).blobGasPrice ? BigInt((input.receipt as any).blobGasPrice) : null;
    const blobFee = blobGasUsed !== null && blobGasPrice !== null ? blobGasUsed * blobGasPrice : null;
    const totalFee = executionFee + (blobFee ?? 0n);

    await saveBatchFeeShadowAccounting({
      batchNumber: input.batchNumber,
      l1TxHash: input.txHash,
      l1GasUsed: input.receipt.gasUsed,
      l1EffectiveGasPrice: gasPrice,
      l1ExecutionFeeWei: executionFee,
      l1BlobGasUsed: blobGasUsed,
      l1BlobGasPrice: blobGasPrice,
      l1BlobFeeWei: blobFee,
      l1TotalFeeWei: totalFee,
      txCount: input.txCount,
      withdrawalCount: input.withdrawalCount,
      wireSize: input.wireArtifact.encodedSize,
      compressedSize: input.wireArtifact.compression?.compressedSize ?? null,
      l2FeeChargedWei: null,
      feeDeltaWei: null,
      daMode: L1_DA_CALLDATA_ENABLED ? 'calldata' : L1_DA_BLOB_ENABLED ? 'blob' : 'none',
    });
  }

  private async getL1FeeOverrides(): Promise<ethers.TransactionRequest> {
    const feeData = await this.l1Provider!.getFeeData();
    const latestBlock = await this.l1Provider!.getBlock('latest');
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

  private async getL1BlobFeeOverrides(): Promise<ethers.TransactionRequest> {
    const rawBlobBaseFee = await this.l1Provider!.send('eth_blobBaseFee', []);
    const blobBaseFee = BigInt(rawBlobBaseFee);
    const maxBlobFeeCap = ethers.parseUnits(L1_BLOB_MAX_FEE_CAP_GWEI, 'gwei');
    const dynamicMaxFeePerBlobGas = (blobBaseFee * L1_BLOB_BASE_FEE_MULTIPLIER_BPS) / 10000n;
    const maxFeePerBlobGas = this.clampWei(
      dynamicMaxFeePerBlobGas > blobBaseFee ? dynamicMaxFeePerBlobGas : blobBaseFee * 2n,
      blobBaseFee,
      maxBlobFeeCap
    );
    return { maxFeePerBlobGas };
  }

  private clampWei(value: bigint, min: bigint, max: bigint): bigint {
    if (value < min) return min;
    if (value > max) return max;
    return value;
  }

  private isInvalidMerkleProofError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes('BridgeFacet: Invalid Merkle proof');
  }

  private async waitForL1Receipt(
    txHash: string,
    confirmations: number,
    label: string
  ): Promise<ethers.TransactionReceipt | null> {
    let receipt: ethers.TransactionReceipt | null;
    try {
      receipt = await this.l1Provider!.waitForTransaction(
        txHash,
        confirmations,
        L1_RECEIPT_TIMEOUT_MS
      );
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

  private async getReceiptTimestamp(blockNumber: number): Promise<Date | undefined> {
    const block = await this.l1Provider!.getBlock(blockNumber);
    if (!block) {
      return undefined;
    }

    return new Date(block.timestamp * 1000);
  }

  private async reconcileQueuedWithdrawalState(
    withdrawal: Withdrawal,
    encodedProof: string,
    txHash?: string,
    relayer?: L1Relayer
  ): Promise<boolean> {
    if (txHash) {
      const receipt = await this.l1Provider!.getTransactionReceipt(txHash);
      if (receipt?.status === 1) {
        await markWithdrawalQueued(
          withdrawal.withdrawalId,
          txHash,
          await this.getReceiptTimestamp(receipt.blockNumber)
        );
        logService('BATCH-SUBMITTER', 'Recovered queued withdrawal from mined receipt', {
          withdrawalId: withdrawal.withdrawalId.slice(0, 10),
          txHash,
        });
        return true;
      }
    }

    const queuedEvent = await this.findQueuedEvent(withdrawal.withdrawalId);
    if (queuedEvent) {
      await markWithdrawalQueued(
        withdrawal.withdrawalId,
        queuedEvent.transactionHash,
        new Date(Number(queuedEvent.args.timestamp) * 1000)
      );
      logService('BATCH-SUBMITTER', 'Recovered queued withdrawal from L1 event', {
        withdrawalId: withdrawal.withdrawalId.slice(0, 10),
        txHash: queuedEvent.transactionHash,
      });
      return true;
    }

    const staticCallFacet = relayer?.bridgeFacet ?? this.getNextQueueRelayer().bridgeFacet;
    try {
      await staticCallFacet.queueWithdrawal.staticCall(
        withdrawal.withdrawalId,
        withdrawal.tokenAddress,
        withdrawal.recipient,
        withdrawal.amount,
        encodedProof
      );
    } catch (error: any) {
      const message = error?.message || String(error);
      if (message.includes('BridgeFacet: Already queued')) {
        const lateQueuedEvent = await this.findQueuedEvent(withdrawal.withdrawalId);
        await markWithdrawalQueued(
          withdrawal.withdrawalId,
          lateQueuedEvent?.transactionHash,
          lateQueuedEvent ? new Date(Number(lateQueuedEvent.args.timestamp) * 1000) : undefined
        );
        return true;
      }
    }

    return false;
  }

  private async findQueuedEvent(withdrawalId: string): Promise<ethers.EventLog | null> {
    const latestBlock = await this.l1Provider!.getBlockNumber();
    const fromBlock = Math.max(0, latestBlock - L1_EVENT_RECONCILE_LOOKBACK_BLOCKS);
    const filter = this.bridgeFacet!.filters.WithdrawalQueued(withdrawalId);

    // Sepolia RPC can time out on broad eth_getLogs ranges. Reconcile in
    // bounded chunks so one timeout does not stall queue catch-up.
    for (let toBlock = latestBlock; toBlock >= fromBlock; toBlock -= L1_EVENT_QUERY_CHUNK_BLOCKS) {
      const chunkFrom = Math.max(fromBlock, toBlock - L1_EVENT_QUERY_CHUNK_BLOCKS + 1);
      const logs = await this.bridgeFacet!.queryFilter(filter, chunkFrom, toBlock);
      if (logs.length > 0) {
        return logs[logs.length - 1] as ethers.EventLog;
      }
    }

    return null;
  }
}

// ═══════════════════════════════════════════════════════
// CONTRACT ABIs
// ═══════════════════════════════════════════════════════

const SEQUENCER_FACET_ABI = [
  'function submitBatch(uint256 l2BlockNumber, bytes32 stateRoot, bytes32 transactionsRoot) external',
  'function submitBatch(uint256 l2BlockNumber, bytes32 stateRoot, bytes32 transactionsRoot, bytes32 withdrawalsRoot) external',
  'function submitStateBatch(uint256 batchNumber, uint256 l2StartBlock, uint256 l2EndBlock, bytes32 preStateRoot, bytes32 postStateRoot, bytes32 transactionsRoot, bytes32 withdrawalsRoot) external',
  'function submitStateBatchWithCalldata(uint256 batchNumber, uint256 l2StartBlock, uint256 l2EndBlock, bytes32 preStateRoot, bytes32 postStateRoot, bytes32 transactionsRoot, bytes32 withdrawalsRoot, bytes batchData) external',
  'function submitStateBatchWithBlob(uint256 batchNumber, uint256 l2StartBlock, uint256 l2EndBlock, bytes32 preStateRoot, bytes32 postStateRoot, bytes32 transactionsRoot, bytes32 withdrawalsRoot, bytes32[] blobVersionedHashes, bytes32 batchDataHash, uint256 batchDataSize) external',
  'function getBatchDACommitment(uint256 batchNumber) external view returns (uint8 daMode, bytes32 daCommitment, bytes32 daDataHash, uint256 daByteSize)',
  'function getLatestL2Block() external view returns (uint256)',
  'function getLatestBatchNumber() external view returns (uint256)',
  'function getStateCommitment(uint256 batchNumber) external view returns (uint256 l2StartBlock, uint256 l2EndBlock, bytes32 preStateRoot, bytes32 postStateRoot, bytes32 transactionsRoot, bytes32 withdrawalsRoot, uint256 timestamp, address sequencer, bool exists)',
  'function getBatchWithdrawalRoot(uint256 batchNumber) external view returns (bytes32)',
  'function getCurrentSequencer(uint256 l2BlockNumber) external view returns (address)',
  'function getBatch(uint256 l2BlockNumber) external view returns (bytes32 stateRoot, bytes32 transactionsRoot, uint256 l1BlockNumber, uint256 timestamp, address sequencer)',
  'event BatchSubmitted(uint256 indexed l2BlockNumber, bytes32 indexed stateRoot, bytes32 transactionsRoot, address indexed sequencer, uint256 timestamp)',
  'event BatchStateCommitmentSubmitted(uint256 indexed batchNumber,uint256 l2StartBlock,uint256 indexed l2EndBlock,bytes32 preStateRoot,bytes32 postStateRoot,bytes32 transactionsRoot,bytes32 withdrawalsRoot,address indexed sequencer,uint256 timestamp)',
];

const BRIDGE_FACET_ABI = [
  'function queueWithdrawal(bytes32 withdrawalId, address token, address to, uint256 amount, bytes memory proof) external',
  'function queueWithdrawalV3(uint256 batchNumber, bytes32 withdrawalId, address token, address to, uint256 amount, bytes32[] proof) external',
  'function queueWithdrawalBatch(uint256 batchNumber, bytes32[] withdrawalIds, address[] tokens, address[] tos, uint256[] amounts, bytes32[][] proofs) external',
  'function getWithdrawalStatus(bytes32 withdrawalId) external view returns (bool queued, bool finalized, uint256 challengeExpiry, uint256 batchNumber, address token, address recipient, uint256 amount)',
  'event WithdrawalQueued(bytes32 indexed withdrawalId,address indexed token,address indexed to,uint256 amount,uint256 timestamp)',
  'event WithdrawalQueuedV3(bytes32 indexed withdrawalId,uint256 indexed batchNumber,address indexed token,address to,uint256 amount,uint256 challengeExpiry)',
  'event WithdrawalBatchQueued(uint256 indexed batchNumber,uint256 attempted,uint256 succeeded)',
  'event WithdrawalSkipped(bytes32 indexed withdrawalId,string reason)',
];

export default BatchSubmitterService;
