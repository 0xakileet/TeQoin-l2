import { ethers } from 'ethers';
import { Config } from '../types';
import { logger, logService } from '../utils/logger';
import {
  EngineAPIClient,
  ExecutionPayload,
  ExecutionPayloadV2,
  ExecutionPayloadV3,
  ForkchoiceState,
  TeQoinEngineConfigEnvelope,
} from '../engine/engine-api-client';
import {
  L1OriginDerivationService,
  PreparedL1OriginPayload,
  assertOriginPayloadPrefix,
} from './l1-origin-derivation.service';
import { deriveDeterministicTimestamp } from './system-config-proof.service';
import {
  CandidateBatchProductionBlockedError,
  CandidateBatchSealCoordinator,
  CandidateSingleBlockCapacityError,
} from './candidate-batch-seal-coordinator';
import { firstRuleL2Block } from './testnet-hardfork-activation';

// ═══════════════════════════════════════════════════════
// BLOCK BUILDER SERVICE
// Builds and submits blocks via Engine API
// ═══════════════════════════════════════════════════════

export class BlockBuilderService {
  private l2Provider: ethers.JsonRpcProvider | null = null;
  private engineAPI: EngineAPIClient | null = null;
  private candidateSealCoordinator: CandidateBatchSealCoordinator | null = null;
  private isRunning: boolean = false;
  private isBuilding: boolean = false;
  private intervalId: NodeJS.Timeout | null = null;
  private blockInterval: number;
  private payloadBuildDelay: number;
  
  private sequencerAddress: string;
  private lastBlockHash: string = ethers.ZeroHash;
  private lastBlockNumber: number = 0;
  private lastBlockTimestamp: bigint = 0n;
  
  constructor(
    private config: Config,
    private readonly l1Origin: L1OriginDerivationService,
  ) {
    this.sequencerAddress = config.sequencer.address;
    this.blockInterval = this.readPositiveDuration('BLOCK_TIME_MS', 5000);

    const requestedBuildDelay = this.readPositiveDuration(
      'BLOCK_PAYLOAD_BUILD_DELAY_MS',
      4000
    );
    const maximumBuildDelay = Math.max(500, this.blockInterval - 500);
    this.payloadBuildDelay = Math.min(requestedBuildDelay, maximumBuildDelay);

    if (requestedBuildDelay !== this.payloadBuildDelay) {
      logger.warn('Block payload build delay capped below block interval', {
        requestedBuildDelay,
        payloadBuildDelay: this.payloadBuildDelay,
        blockInterval: this.blockInterval,
      });
    }
  }
  
  /**
   * Start block building
   */
  async start(): Promise<void> {
    logService('BLOCK-BUILDER', 'Starting...');
    
    try {
      // Connect to L2 RPC
      this.l2Provider = new ethers.JsonRpcProvider(this.config.l2.rpcUrl);
      if (this.config.settlement.mode === 'candidate-v5-blob') {
        this.candidateSealCoordinator = CandidateBatchSealCoordinator.create(
          this.config,
          this.l2Provider,
        );
      }
      
      // Initialize Engine API client
      this.engineAPI = new EngineAPIClient(
        this.config.l2.engineUrl || 'http://localhost:8552',
        this.config.l2.jwtSecretPath || '/root/optimistic-rollup/infrastructure/docker/jwt.hex'
      );
      
      // Test connectivity
      const isConnected = await this.engineAPI.ping();
      if (!isConnected) {
        throw new Error('Cannot connect to Engine API');
      }
      
      // Get current block state
      await this.initializeState();

      // Geth intentionally forgets runtime authorization after restart. Reprove
      // the current post-fork head from historical L1 evidence before it can be
      // used as a forkchoice parent.
      if (
        this.config.l1Origin.mode === 'engine'
        && BigInt(this.lastBlockNumber) >= firstRuleL2Block(this.config.l1Origin.activationL2Block)
      ) {
        const authenticatedHead = await this.l1Origin.reauthenticateIncludedPayload(
          BigInt(this.lastBlockNumber),
          this.lastBlockHash,
        );
        const accepted = await this.engineAPI.authenticateTeQoinPayloadV1(
          this.lastBlockHash,
          toEngineConfigEnvelope(authenticatedHead),
        );
        if (!accepted) throw new Error('Geth rejected post-restart L1-authenticated head replay');
        logger.info('Reauthenticated current post-fork head through Engine API', {
          blockNumber: this.lastBlockNumber,
          blockHash: this.lastBlockHash.slice(0, 10) + '...',
        });
      }
      await this.candidateSealCoordinator?.reconcileCanonicalHead(
        BigInt(this.lastBlockNumber),
        this.lastBlockHash,
      );
      
      this.isRunning = true;
      
      // Start block production loop (every 5 seconds)
      this.intervalId = setInterval(() => {
        this.buildAndSubmitBlock().catch((error) => {
          logger.error('Error in block building loop', { error: error.message });
        });
      }, this.blockInterval);
      
      logService('BLOCK-BUILDER', 'Started successfully', {
        blockInterval: `${this.blockInterval}ms`,
        payloadBuildDelay: `${this.payloadBuildDelay}ms`,
        sequencer: this.sequencerAddress,
      });
      
    } catch (error: any) {
      logService('BLOCK-BUILDER', 'Failed to start', { error: error.message });
      throw error;
    }
  }
  
  /**
   * Initialize state from current chain
   */
  private async initializeState(): Promise<void> {
    const latestBlock = await this.l2Provider!.getBlock('latest');
    
    if (latestBlock) {
      this.lastBlockHash = latestBlock.hash!;
      this.lastBlockNumber = latestBlock.number;
      this.lastBlockTimestamp = BigInt(latestBlock.timestamp);
      
      logger.info('Initialized from chain', {
        blockNumber: this.lastBlockNumber,
        blockHash: this.lastBlockHash.slice(0, 10) + '...',
      });
    } else {
      // Genesis block
      this.lastBlockHash = ethers.ZeroHash;
      this.lastBlockNumber = 0;
      this.lastBlockTimestamp = 0n;
      
      logger.info('Starting from genesis');
    }
  }
  
  private async buildAndSubmitBlock(): Promise<void> {
    if (!this.isRunning) return;
    if (this.isBuilding) {
      logger.warn('Skipping overlapping block build', {
        nextBlockNumber: this.lastBlockNumber + 1,
      });
      return;
    }

    this.isBuilding = true;

    let preparedOrigin: PreparedL1OriginPayload | null = null;
    let payload: ExecutionPayloadV2 | ExecutionPayloadV3 | null = null;
    let canonicalized = false;
    try {
      const blockNumber = this.lastBlockNumber + 1;
      await this.candidateSealCoordinator?.assertProductionMayContinue(
        BigInt(this.lastBlockNumber),
      );
      preparedOrigin = await this.l1Origin.preparePayload(BigInt(blockNumber));
      if (this.config.l1Origin.mode === 'engine' && !preparedOrigin) {
        throw new Error('Post-fork block construction requires authenticated L1-origin context');
      }
      const timestamp = preparedOrigin
        ? deriveDeterministicTimestamp({
          parentTimestamp: this.lastBlockTimestamp,
          originTimestamp: BigInt(preparedOrigin.consensusContext.l1Header.timestamp),
          blockTimeSeconds: BigInt(preparedOrigin.consensusContext.l2BlockTimeSeconds),
          maxSequencerDriftSeconds: BigInt(preparedOrigin.consensusContext.maxSequencerDriftSeconds),
        })
        : BigInt(Math.floor(Date.now() / 1000));

      logger.info('Building block', {
        blockNumber,
        timestamp: timestamp.toString(),
        timestampSource: preparedOrigin ? 'authenticated-l1-origin' : 'legacy-wall-clock',
      });

      const engineConfig = preparedOrigin
        ? toEngineConfigEnvelope(preparedOrigin)
        : null;
      const payloadAttributes = {
        timestamp: ethers.toBeHex(timestamp),
        prevRandao: preparedOrigin
          ? preparedOrigin.consensusContext.l1Header.prevRandao
          : ethers.keccak256(ethers.toUtf8Bytes(`legacy-random-${timestamp}`)),
        suggestedFeeRecipient: this.sequencerAddress,
        withdrawals: [],
        ...(preparedOrigin
          ? {
            parentBeaconBlockRoot: preparedOrigin.consensusContext.l1Header.parentBeaconBlockRoot,
            transactions: preparedOrigin.rawTransactions,
            noTxPool: preparedOrigin.noTxPool,
            teqoinConfig: engineConfig!,
          }
          : {}),
      };

      const forkchoiceState: ForkchoiceState = {
        headBlockHash: this.lastBlockHash,
        safeBlockHash: ethers.ZeroHash,
        // Keep finalized unset here. After an execution-node restart/repair,
        // Geth can reject an otherwise-valid forkchoice if the local finalized
        // marker is behind or temporarily inconsistent with the canonical head.
        finalizedBlockHash: ethers.ZeroHash,
      };

      logger.debug('Requesting Geth to build block');
    
      const buildResult = preparedOrigin
        ? await this.engineAPI!.forkchoiceUpdatedV3(forkchoiceState, payloadAttributes)
        : await this.engineAPI!.forkchoiceUpdatedV2(forkchoiceState, payloadAttributes);

      if (!buildResult.payloadId) {
        throw new Error('No payload ID returned');
      }

      logger.debug('Build request accepted', { payloadId: buildResult.payloadId });

    // Give Geth enough time to assemble transactions from the txpool. Calling
    // getPayload ends construction, so fetching too early publishes an empty
    // payload when the pool is large.
      await new Promise(resolve => setTimeout(resolve, this.payloadBuildDelay));

    // GET THE PAYLOAD GETH BUILT
      if (preparedOrigin && this.candidateSealCoordinator) {
        const preview = await this.engineAPI!.getPayloadTeQoinPreviewV1(
          buildResult.payloadId,
          this.config.settlement.l2MessagePasserAddress!,
        );
        payload = preview.executionPayload;
        assertPayloadConsensus(payload as ExecutionPayloadV3, preparedOrigin, timestamp);
        await this.candidateSealCoordinator.assessTentativePayload(preparedOrigin, preview);
      } else {
        const payloadResponse = preparedOrigin
          ? await this.engineAPI!.getPayloadV3(buildResult.payloadId)
          : await this.engineAPI!.getPayloadV2(buildResult.payloadId);
        payload = payloadResponse.executionPayload;
      }

      if (preparedOrigin) {
        assertPayloadConsensus(payload as ExecutionPayloadV3, preparedOrigin, timestamp);
      }

      logger.debug('Payload retrieved', {
        blockNumber: payload.blockNumber,
        blockHash: payload.blockHash.slice(0, 10) + '...',
        transactions: payload.transactions.length,
      });

    //  SUBMIT THE PAYLOAD
      const payloadResult = preparedOrigin
        ? await this.engineAPI!.newPayloadV3(
          payload as ExecutionPayloadV3,
          collectBlobVersionedHashes(payload.transactions),
          preparedOrigin.consensusContext.l1Header.parentBeaconBlockRoot,
          engineConfig!,
        )
        : await this.engineAPI!.newPayloadV2(payload);

      if (payloadResult.status !== 'VALID' && payloadResult.status !== 'ACCEPTED') {
        throw new Error(`Payload rejected: ${payloadResult.status}`);
      }

      logger.debug('Payload accepted', { status: payloadResult.status });

    // UPDATE FORKCHOICE TO FINALIZ
      const finalForkchoice: ForkchoiceState = {
        headBlockHash: payload.blockHash,
        safeBlockHash: ethers.ZeroHash,
        finalizedBlockHash: ethers.ZeroHash,
      };

      const finalResult = preparedOrigin
        ? await this.engineAPI!.forkchoiceUpdatedV3(finalForkchoice)
        : await this.engineAPI!.forkchoiceUpdatedV2(finalForkchoice);

      if (finalResult.payloadStatus.status !== 'VALID') {
        throw new Error(`Forkchoice failed: ${finalResult.payloadStatus.status}`);
      }
      canonicalized = true;

    // UPDATE OUR STATE
      this.lastBlockHash = payload.blockHash;
      this.lastBlockNumber = parseInt(payload.blockNumber, 16);
      this.lastBlockTimestamp = BigInt(payload.timestamp);

      await this.l1Origin.commitPayload(preparedOrigin, payload);
      if (preparedOrigin && this.candidateSealCoordinator) {
        await this.candidateSealCoordinator.markCanonical(
          preparedOrigin,
          payload as ExecutionPayloadV3,
        );
      }

      logger.info('Block built successfully', {
        blockNumber: this.lastBlockNumber,
        blockHash: payload.blockHash.slice(0, 10) + '...',
        transactions: payload.transactions.length,
      });

    } catch (error: any) {
      if (preparedOrigin && !canonicalized) {
        try {
          const canonical = await this.l2Provider!.getBlock(Number(preparedOrigin.l2BlockNumber));
          if (payload && canonical?.hash?.toLowerCase() === payload.blockHash.toLowerCase()) {
            canonicalized = true;
            this.lastBlockHash = payload.blockHash;
            this.lastBlockNumber = Number(preparedOrigin.l2BlockNumber);
            this.lastBlockTimestamp = BigInt(canonical.timestamp);
            await this.l1Origin.commitPayload(preparedOrigin, payload);
            if (this.candidateSealCoordinator) {
              await this.candidateSealCoordinator.markCanonical(
                preparedOrigin,
                payload as ExecutionPayloadV3,
              );
            }
          } else {
            await this.l1Origin.abortPayload(preparedOrigin);
          }
        } catch (recoveryError) {
          logger.error('Failed to reconcile prepared L1-origin payload; leaving it durable for restart', {
            blockNumber: preparedOrigin.l2BlockNumber.toString(),
            error: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
          });
        }
      }
      if (error instanceof CandidateBatchProductionBlockedError) {
        logger.info('Candidate production paused at deterministic batch seal', {
          batchNumber: error.seal.batchNumber.toString(),
          l2EndBlock: error.seal.l2EndBlock.toString(),
          reason: error.seal.reason,
        });
      } else {
        if (error instanceof CandidateSingleBlockCapacityError) this.isRunning = false;
        logger.error('Failed to build block', {
          error: error.message,
          blockNumber: this.lastBlockNumber + 1,
          fatal: error instanceof CandidateSingleBlockCapacityError,
        });
      }
    } finally {
      this.isBuilding = false;
    }
  }

  private readPositiveDuration(name: string, fallback: number): number {
    const raw = process.env[name];
    if (!raw) return fallback;

    const value = Number(raw);
    if (!Number.isInteger(value) || value <= 0) {
      logger.warn('Invalid duration configuration; using fallback', {
        name,
        value: raw,
        fallback,
      });
      return fallback;
    }

    return value;
  }
  
  /**
   * Stop block building
   */
  async stop(): Promise<void> {
    logService('BLOCK-BUILDER', 'Stopping...');
    
    this.isRunning = false;
    
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    await this.candidateSealCoordinator?.close();
    this.candidateSealCoordinator = null;
    await this.l2Provider?.destroy();
    this.l2Provider = null;
    
    logService('BLOCK-BUILDER', 'Stopped');
  }
  
  /**
   * Check if service is running
   */
  isActive(): boolean {
    return this.isRunning;
  }
  
  /**
   * Get current block number
   */
  getCurrentBlockNumber(): number {
    return this.lastBlockNumber;
  }
}

export default BlockBuilderService;

export function toEngineConfigEnvelope(prepared: PreparedL1OriginPayload): TeQoinEngineConfigEnvelope {
  const context = prepared.consensusContext;
  if (prepared.noTxPool) {
    throw new Error('Canonical post-fork production forbids noTxPool=true');
  }
  if (
    BigInt(context.l1Header.number) !== prepared.l1OriginNumber
    || context.l1Header.hash.toLowerCase() !== prepared.l1OriginHash.toLowerCase()
  ) {
    throw new Error('Prepared origin metadata differs from its authenticated L1 header');
  }
  return {
    schemaVersion: '0x1',
    batchNumber: ethers.toBeHex(BigInt(context.batchNumber)),
    batchStartL2Block: ethers.toBeHex(BigInt(context.batchStartL2Block)),
    blocksPerBatch: ethers.toBeHex(BigInt(context.blocksPerBatch)),
    configVersion: ethers.toBeHex(BigInt(context.configVersion)),
    configHash: context.configHash,
    l2BlockGasLimit: ethers.toBeHex(BigInt(context.l2BlockGasLimit)),
    l2BlockTimeSeconds: ethers.toBeHex(BigInt(context.l2BlockTimeSeconds)),
    maxSequencerDriftSeconds: ethers.toBeHex(BigInt(context.maxSequencerDriftSeconds)),
    maxL1OriginLagBlocks: ethers.toBeHex(BigInt(context.maxL1OriginLagBlocks)),
    originMaxTransactionsPerBlock: ethers.toBeHex(BigInt(context.originMaxTransactionsPerBlock)),
    originMaxGasPerBlock: ethers.toBeHex(BigInt(context.originMaxGasPerBlock)),
    maxForcedCallGas: ethers.toBeHex(BigInt(context.maxForcedCallGas)),
    batchCodecVersion: ethers.toBeHex(BigInt(context.batchCodecVersion)),
    batchCompressionVersion: ethers.toBeHex(BigInt(context.batchCompressionVersion)),
    l1OriginNumber: ethers.toBeHex(BigInt(context.l1Header.number)),
    l1OriginHash: context.l1Header.hash,
    l1OriginTimestamp: ethers.toBeHex(BigInt(context.l1Header.timestamp)),
    l1OriginPrevRandao: context.l1Header.prevRandao,
    l1OriginParentBeaconBlockRoot: context.l1Header.parentBeaconBlockRoot,
  };
}

function assertPayloadConsensus(
  payload: ExecutionPayloadV3,
  prepared: PreparedL1OriginPayload,
  timestamp: bigint,
): void {
  const context = prepared.consensusContext;
  const expectedGasLimit = BigInt(context.l2BlockGasLimit);
  if (BigInt(payload.blockNumber) !== prepared.l2BlockNumber) {
    throw new Error('Engine V3 payload has the wrong L2 block number');
  }
  if (BigInt(payload.timestamp) !== timestamp) {
    throw new Error('Engine V3 payload changed the deterministic timestamp');
  }
  if (payload.prevRandao.toLowerCase() !== context.l1Header.prevRandao.toLowerCase()) {
    throw new Error('Engine V3 payload changed authenticated L1 prevRandao');
  }
  if (BigInt(payload.gasLimit) !== expectedGasLimit) {
    throw new Error(
      `Engine V3 payload gas limit mismatch expected=${expectedGasLimit} actual=${BigInt(payload.gasLimit)}`,
    );
  }
  if (BigInt(payload.gasUsed) > expectedGasLimit) {
    throw new Error('Engine V3 payload gas used exceeds authenticated block gas limit');
  }
  if (payload.blobGasUsed === undefined || payload.excessBlobGas === undefined) {
    throw new Error('Engine V3 payload omitted Cancun blob accounting fields');
  }
  assertOriginPayloadPrefix(prepared, payload);
}

function collectBlobVersionedHashes(transactions: readonly string[]): string[] {
  const hashes: string[] = [];
  for (const raw of transactions) {
    const transaction = ethers.Transaction.from(raw);
    if (transaction.type !== 3) continue;
    const transactionHashes = transaction.blobVersionedHashes;
    if (!transactionHashes) throw new Error('Type-3 transaction omitted blob versioned hashes');
    for (const hash of transactionHashes) {
      if (!ethers.isHexString(hash, 32)) throw new Error('Invalid blob versioned hash in payload');
      hashes.push(hash.toLowerCase());
    }
  }
  return hashes;
}
