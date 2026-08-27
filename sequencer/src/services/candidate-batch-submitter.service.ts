import { ethers } from 'ethers';
import { Config } from '../types';
import { logger, logService } from '../utils/logger';
import { getSharedL1Signer, runWithL1SendLock } from './l1-signer-coordinator.service';
import { L1OriginRepository } from '../database/l1-origin.repository';
import {
  CandidateBatchSealRecord,
  CandidateBlobLifecycleRecord,
  CandidateSettlementRepository,
} from '../database/candidate-settlement.repository';
import {
  CandidateBatchV5Artifact,
  CandidateBatchV5Builder,
  NativeBatchHeaderV5,
  toBlockMetadataMap,
} from './candidate-batch-v5-builder';
import { BatchArtifactStore } from './batch-artifact-store.service';
import {
  HardforkCheckpoint,
  checkpointFirstRuleL2Block,
  checkpointL2Anchor,
  loadAndVerifyCheckpoint,
} from './testnet-hardfork-checkpoint';
import { firstRuleL2Block } from './testnet-hardfork-activation';
import {
  CANDIDATE_SEQUENCER_ABI,
  unwrapCandidateBatchRecordResult,
} from './candidate-settlement-abi';

const GENESIS_PARENT_HASH = ethers.id('TEQOIN_BATCH_GENESIS_V5').toLowerCase();
const MAX_BLOBS_PER_BATCH = 6;

const SYSTEM_CONFIG_ABI = [
  'function L2_CHAIN_ID() view returns (uint256)',
  'function configVersionForBatch(uint256 batchNumber) view returns (uint256)',
  'function configHashAtVersion(uint256 version) view returns (bytes32)',
  'function configForBatch(uint256 batchNumber) view returns ((uint64 challengePeriod,uint64 forcedInclusionWindow,uint32 l1BaseFeeScalar,uint32 blobBaseFeeScalar,uint32 batchCodecVersion,uint32 batchCompressionVersion,uint32 originMaxTransactionsPerBlock,uint64 originMaxGasPerBlock,uint64 maxForcedCallGas,uint64 l2BlockGasLimit,uint32 l2BlockTimeSeconds,uint64 maxSequencerDriftSeconds,uint16 maxL1OriginLagBlocks,uint256 forcedInclusionFee,uint256 proposerBond,uint256 blocksPerBatch,address guardian,uint256 daPolicyCount,bytes32 daPolicyHistoryHash,uint256 activationBatch,bytes32 configHash))',
  'function requiredDaModeAtVersion(uint256 batchNumber,uint256 version) view returns (uint8)',
];

interface BatchState {
  latestBatch: bigint;
  latestL2Block: bigint;
  latestFinalized: bigint;
  firstInvalid: bigint;
}

interface BatchRecord {
  headerHash: string;
  postStateRoot: string;
  forcedTransactionsConsumed: bigint;
  l2EndBlock: bigint;
  l2EndBlockHash: string;
  l2MessagePasserStorageRoot: string;
  status: number;
}

interface ConfigSnapshot {
  version: bigint;
  hash: string;
  maximumBlocks: bigint;
  codecVersion: bigint;
  compressionVersion: bigint;
  requiredDaMode: bigint;
}

interface CandidateRelayer {
  privateKey: string;
  address: string;
  key: string;
  wallet: ethers.Wallet;
}

/**
 * Fresh Header-V5 / Codec-V3 settlement service for the testnet hard fork.
 *
 * It is intentionally separate from BatchSubmitterService. The two epochs use
 * different contracts, database tables, artifact schemas, and submission
 * methods. The default configuration never constructs this class.
 */
export class CandidateBatchSubmitterService {
  private readonly l1Provider: ethers.JsonRpcProvider;
  private readonly l2Provider: ethers.JsonRpcProvider;
  private readonly sequencer: ethers.Contract;
  private readonly systemConfig: ethers.Contract;
  private readonly originRepository: L1OriginRepository;
  private readonly repository: CandidateSettlementRepository;
  private readonly artifactStore: BatchArtifactStore;
  private readonly native: NativeBatchHeaderV5;
  private readonly builder: CandidateBatchV5Builder;
  private checkpoint: HardforkCheckpoint | null = null;
  private relayer: CandidateRelayer | null = null;
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly config: Config,
    dependencies?: {
      l1Provider?: ethers.JsonRpcProvider;
      l2Provider?: ethers.JsonRpcProvider;
      originRepository?: L1OriginRepository;
      repository?: CandidateSettlementRepository;
      artifactStore?: BatchArtifactStore;
      native?: NativeBatchHeaderV5;
    },
  ) {
    if (config.settlement.mode === 'legacy') {
      throw new Error('CandidateBatchSubmitterService cannot run in legacy mode');
    }
    this.l1Provider = dependencies?.l1Provider || new ethers.JsonRpcProvider(config.l1.rpcUrl);
    this.l2Provider = dependencies?.l2Provider || new ethers.JsonRpcProvider(config.l2.rpcUrl);
    this.sequencer = new ethers.Contract(config.l1.diamondAddress, CANDIDATE_SEQUENCER_ABI, this.l1Provider);
    this.systemConfig = new ethers.Contract(
      config.settlement.systemConfigAddress!,
      SYSTEM_CONFIG_ABI,
      this.l1Provider,
    );
    this.originRepository = dependencies?.originRepository || new L1OriginRepository();
    this.repository = dependencies?.repository || new CandidateSettlementRepository();
    this.artifactStore = dependencies?.artifactStore || new BatchArtifactStore(
      process.env.BATCH_ARTIFACT_STORE_DIR || '/data/TeQoin/batch-artifact-store',
      true,
    );
    this.native = dependencies?.native || require(config.settlement.nativeCorePath) as NativeBatchHeaderV5;
    this.builder = new CandidateBatchV5Builder(this.l2Provider, this.native);
  }

  async start(): Promise<void> {
    if (this.running) return;
    await this.preflight();
    this.running = true;
    logService('CANDIDATE-BATCH-V5', 'Started', {
      mode: this.config.settlement.mode,
      epochId: this.config.settlement.epochId,
      activationL2Block: this.config.settlement.activationL2Block.toString(),
    });
    await this.runOnce();
    this.timer = setInterval(() => {
      this.runOnce().catch((error) => {
        logger.error('Candidate V5 settlement tick failed', { error: errorMessage(error) });
      });
    }, this.config.settlement.pollIntervalMs);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.inFlight) await this.inFlight;
    await Promise.all([this.l1Provider.destroy(), this.l2Provider.destroy()]);
  }

  isActive(): boolean {
    return this.running;
  }

  async runOnce(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.tick();
    try {
      await this.inFlight;
    } finally {
      this.inFlight = null;
    }
  }

  private async preflight(): Promise<void> {
    const [l1Network, l2Network, settlementCode, systemConfigCode] = await Promise.all([
      this.l1Provider.getNetwork(),
      this.l2Provider.getNetwork(),
      this.l1Provider.getCode(this.config.l1.diamondAddress),
      this.l1Provider.getCode(this.config.settlement.systemConfigAddress!),
    ]);
    if (l1Network.chainId !== BigInt(this.config.l1.chainId)) throw new Error('Candidate L1 chain mismatch');
    if (l2Network.chainId !== BigInt(this.config.l2.chainId)) throw new Error('Candidate L2 chain mismatch');
    if (settlementCode === '0x' || systemConfigCode === '0x') throw new Error('Candidate settlement wiring has no code');

    const path = this.config.settlement.checkpointManifestPath;
    if (path) {
      this.checkpoint = loadAndVerifyCheckpoint(path, this.config.settlement.checkpointManifestHash);
      this.assertCheckpointConfiguration(this.checkpoint);
      await this.assertCheckpointSystemConfigAnchor(this.checkpoint);
    } else if (this.config.settlement.mode === 'candidate-v5-blob') {
      throw new Error('Candidate Blob submission cannot run without a signed pinned checkpoint');
    }

    const state = await this.readBatchState();
    const genesis = await this.readBatchRecord(0n);
    if (genesis.headerHash !== GENESIS_PARENT_HASH) throw new Error('Candidate batch zero has the wrong Header V5 genesis hash');
    if (this.checkpoint) this.assertGenesisAnchor(state, genesis, this.checkpoint);
    if (state.firstInvalid !== 0n) throw new Error(`Candidate settlement chain is invalid from batch ${state.firstInvalid}`);

    const configSnapshot = await this.readConfigSnapshot(state.latestBatch + 1n);
    if (configSnapshot.codecVersion !== 3n || configSnapshot.compressionVersion !== 1n) {
      throw new Error('Candidate SystemConfig is not frozen to Codec V3 / compression V1');
    }
    if (configSnapshot.requiredDaMode !== 2n) {
      throw new Error(`Candidate batch ${state.latestBatch + 1n} does not require Blob DA`);
    }

    if (this.config.settlement.mode === 'candidate-v5-blob') {
      this.relayer = await this.selectRelayer();
      const balance = await this.l1Provider.getBalance(this.relayer.address);
      if (balance === 0n) throw new Error(`Candidate proposer ${this.relayer.address} has zero L1 balance`);
    }
  }

  private async tick(): Promise<void> {
    await this.reconcileLifecycles();
    const state = await this.readBatchState();
    if (state.firstInvalid !== 0n) {
      throw new Error(`Candidate chain halted by invalid batch ${state.firstInvalid}`);
    }
    const batchNumber = state.latestBatch + 1n;
    const startBlock = state.latestL2Block + 1n;
    const firstRuleBlock = firstRuleL2Block(this.config.settlement.activationL2Block);
    if (batchNumber === 1n && startBlock !== firstRuleBlock) {
      throw new Error(`First candidate batch must start at rule-active block ${firstRuleBlock}`);
    }

    const l2Head = BigInt(await this.l2Provider.getBlockNumber());
    const configSnapshot = await this.readConfigSnapshot(batchNumber);
    const seal = this.config.settlement.mode === 'candidate-v5-blob'
      ? await this.repository.getSeal(this.config.settlement.epochId, batchNumber)
      : null;
    if (this.config.settlement.mode === 'candidate-v5-blob' && !seal) return;
    if (seal) assertSealMatchesSchedule(seal, startBlock, configSnapshot);
    const existingLifecycle = seal
      ? await this.repository.getLifecycle(this.config.settlement.epochId, batchNumber)
      : null;
    if (existingLifecycle?.state === 'CONFIRMED' || existingLifecycle?.state === 'VERIFIED') return;
    const endBlock = seal?.l2EndBlock ?? (startBlock + configSnapshot.maximumBlocks - 1n);
    if (l2Head < endBlock) return;

    if (this.config.settlement.mode === 'candidate-v5-shadow') {
      const existing = await this.repository.getSubmission(this.config.settlement.epochId, batchNumber);
      if (existing) return;
    }

    const previous = await this.readBatchRecord(state.latestBatch);
    const included = await this.originRepository.getIncludedBlocks(startBlock, endBlock);
    for (const block of included) {
      const context = block.consensusContext;
      if (
        BigInt(context.batchNumber) !== batchNumber
        || BigInt(context.batchStartL2Block) !== startBlock
        || BigInt(context.configVersion) !== configSnapshot.version
        || context.configHash.toLowerCase() !== configSnapshot.hash
      ) {
        throw new Error(`L2 block ${block.l2BlockNumber} was built under the wrong batch config`);
      }
    }
    const artifact = await this.builder.build({
      l2ChainId: BigInt(this.config.l2.chainId),
      l1ChainId: BigInt(this.config.l1.chainId),
      settlementContract: this.config.l1.diamondAddress,
      l2Bridge: this.config.l2.contracts.bridge,
      l2MessagePasser: this.config.settlement.l2MessagePasserAddress!,
      batchNumber,
      l2StartBlock: startBlock,
      l2EndBlock: endBlock,
      configVersion: configSnapshot.version,
      configHash: configSnapshot.hash,
      forcedQueueStart: previous.forcedTransactionsConsumed,
      blockMetadata: toBlockMetadataMap(included),
      parentBatchHash: previous.headerHash,
    });
    if (artifact.codec.agreedPreStateRoot.toLowerCase() !== previous.postStateRoot) {
      throw new Error('Candidate artifact pre-state does not match accepted parent batch');
    }
    if (seal) assertArtifactMatchesSeal(artifact, seal);
    await this.repository.saveBuiltArtifact({
      epochId: this.config.settlement.epochId,
      batchNumber,
      l2StartBlock: startBlock,
      l2EndBlock: endBlock,
      headerHash: artifact.header.headerHash,
      headerJson: JSON.stringify(artifact.header.header),
      outputRoot: artifact.header.outputRoot,
      submitCalldata: artifact.header.submitCalldata,
      codecHash: ethers.keccak256(artifact.codec.data),
      codecData: artifact.codec.data,
      codecCanonicalJson: artifact.codec.canonicalJson,
      compressedHash: ethers.keccak256(artifact.compression.data),
      compressedData: artifact.compression.data,
      compressionAlgorithm: 'zstd',
      blobVersionedHashes: artifact.blob.blobVersionedHashes,
    });

    if (this.config.settlement.mode === 'candidate-v5-shadow') {
      logService('CANDIDATE-BATCH-V5', 'Shadow artifact verified', {
        epochId: this.config.settlement.epochId,
        batchNumber: batchNumber.toString(),
        range: `${startBlock}-${endBlock}`,
        headerHash: artifact.header.headerHash,
        codecBytes: artifact.codec.data.length,
        compressedBytes: artifact.compression.data.length,
        blobCount: artifact.blob.blobVersionedHashes.length,
      });
      return;
    }

    const lifecycle = existingLifecycle
      ?? await this.repository.getLifecycle(this.config.settlement.epochId, batchNumber);
    if (lifecycle?.state === 'CONFIRMED' || lifecycle?.state === 'VERIFIED') return;
    await this.submitBlobBatch(artifact, lifecycle);
  }

  private async submitBlobBatch(
    artifact: CandidateBatchV5Artifact,
    previousLifecycle: CandidateBlobLifecycleRecord | null,
  ): Promise<void> {
    if (!this.relayer) throw new Error('Candidate Blob proposer was not initialized');
    const batchNumber = BigInt(artifact.header.header.batchNumber);
    const attempt = (previousLifecycle?.attempts ?? 0) + 1;
    if (attempt > this.config.settlement.maxAttempts) {
      await this.repository.transitionLifecycle({
        epochId: this.config.settlement.epochId,
        batchNumber,
        nextState: 'FAILED_FATAL',
        attempts: previousLifecycle?.attempts ?? attempt,
        failureCode: 'MAX_ATTEMPTS',
        failureReason: `Candidate Blob batch exceeded ${this.config.settlement.maxAttempts} attempts`,
      });
      throw new Error(`Candidate batch ${batchNumber} exceeded maximum submission attempts`);
    }

    const currentSnapshot = await this.readConfigSnapshot(batchNumber);
    if (
      currentSnapshot.version.toString() !== artifact.header.header.configVersion
      || currentSnapshot.hash.toLowerCase() !== artifact.header.header.configHash.toLowerCase()
      || currentSnapshot.requiredDaMode !== 2n
    ) throw new Error('SystemConfig changed after candidate artifact construction');

    const existingNonce = previousLifecycle?.state === 'FAILED_RETRYABLE'
      ? previousLifecycle.nonce
      : null;
    const nonce = existingNonce ?? BigInt(await this.l1Provider.getTransactionCount(this.relayer.address, 'pending'));
    await this.repository.transitionLifecycle({
      epochId: this.config.settlement.epochId,
      batchNumber,
      nextState: 'CREATED',
      signerAddress: this.relayer.address,
      nonce,
      blobVersionedHashes: artifact.blob.blobVersionedHashes,
      daCommitment: artifact.header.header.daCommitment,
      daDataHash: artifact.header.header.compressedDataHash,
      daByteSize: artifact.compression.data.length,
      headerHash: artifact.header.headerHash,
      attempts: attempt,
      replacementTxHash: previousLifecycle?.txHash ?? previousLifecycle?.replacementTxHash ?? null,
    });
    let fees: Awaited<ReturnType<CandidateBatchSubmitterService['dynamicFees']>>;
    try {
      fees = await this.dynamicFees(attempt);
    } catch (error) {
      await this.failLifecycle(
        await this.repository.getLifecycle(this.config.settlement.epochId, batchNumber),
        batchNumber,
        attempt,
        'FEE_DISCOVERY',
        error,
        false,
        nonce,
      );
      throw error;
    }
    const sidecars = artifact.blob.sidecars.map((sidecar) => ({
      data: sidecar.blob,
      commitment: sidecar.commitment,
      proof: sidecar.proof,
    }));
    const unsignedForEstimate: ethers.TransactionRequest = {
      from: this.relayer.address,
      to: this.config.l1.diamondAddress,
      data: artifact.header.submitCalldata,
      type: 3,
      value: 0n,
      nonce: safeNumber(nonce, 'candidate L1 nonce'),
      chainId: this.config.l1.chainId,
      maxFeePerGas: fees.maxFeePerGas,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      maxFeePerBlobGas: fees.maxFeePerBlobGas,
      blobs: sidecars,
      blobVersionedHashes: artifact.blob.blobVersionedHashes,
    };
    let gasEstimate: bigint;
    try {
      gasEstimate = await this.l1Provider.estimateGas(unsignedForEstimate);
    } catch (error) {
      await this.failLifecycle(previousLifecycle, batchNumber, attempt, 'ESTIMATE_GAS', error, false, nonce);
      throw error;
    }
    const gasLimit = gasEstimate * BigInt(this.config.settlement.gasSafetyBps) / 10_000n;
    const unsigned: ethers.TransactionRequest = { ...unsignedForEstimate, gasLimit };
    const transactionRequest = serializableTransactionRequest(unsigned, artifact.blob.blobVersionedHashes);

    await this.repository.transitionLifecycle({
      epochId: this.config.settlement.epochId,
      batchNumber,
      nextState: 'CREATED',
      signerAddress: this.relayer.address,
      nonce,
      transactionRequest,
      blobVersionedHashes: artifact.blob.blobVersionedHashes,
      daCommitment: artifact.header.header.daCommitment,
      daDataHash: artifact.header.header.compressedDataHash,
      daByteSize: artifact.compression.data.length,
      headerHash: artifact.header.headerHash,
      attempts: attempt,
    });

    await runWithL1SendLock(this.relayer.key, async () => {
      let signed: string;
      try {
        signed = await this.relayer!.wallet.signTransaction(unsigned);
      } catch (error) {
        await this.failLifecycle(
          await this.repository.getLifecycle(this.config.settlement.epochId, batchNumber),
          batchNumber,
          attempt,
          'SIGNING',
          error,
          true,
          nonce,
        );
        throw error;
      }
      const parsed = ethers.Transaction.from(signed);
      if (parsed.type !== 3 || !parsed.hash || parsed.blobVersionedHashes?.length !== artifact.blob.blobVersionedHashes.length) {
        const error = new Error('Signed candidate transaction is not the expected type-3 Blob transaction');
        await this.failLifecycle(
          await this.repository.getLifecycle(this.config.settlement.epochId, batchNumber),
          batchNumber,
          attempt,
          'SIGNED_TRANSACTION_INVALID',
          error,
          true,
          nonce,
        );
        throw error;
      }
      await this.repository.transitionLifecycle({
        epochId: this.config.settlement.epochId,
        batchNumber,
        nextState: 'SIGNED',
        rawSignedTransaction: signed,
        txHash: parsed.hash,
        attempts: attempt,
      });

      try {
        await this.l1Provider.broadcastTransaction(signed);
      } catch (error) {
        if (!isAlreadyKnown(error)) {
          const signedState = await this.repository.getLifecycle(this.config.settlement.epochId, batchNumber);
          await this.failLifecycle(signedState, batchNumber, attempt, 'BROADCAST', error, false, nonce);
          throw error;
        }
      }
      await this.repository.transitionLifecycle({
        epochId: this.config.settlement.epochId,
        batchNumber,
        nextState: 'SENT',
        txHash: parsed.hash,
        attempts: attempt,
      });
    });

    const lifecycle = await this.repository.getLifecycle(this.config.settlement.epochId, batchNumber);
    if (!lifecycle?.txHash) throw new Error('Candidate transaction hash was not persisted');
    const receipt = await this.waitForReceipt(lifecycle.txHash);
    if (!receipt) {
      await this.repository.transitionLifecycle({
        epochId: this.config.settlement.epochId,
        batchNumber,
        nextState: 'FAILED_RETRYABLE',
        failureCode: 'RECEIPT_TIMEOUT',
        failureReason: `No receipt after ${this.config.settlement.receiptTimeoutMs}ms`,
        attempts: attempt,
      });
      return;
    }
    await this.confirmReceipt(artifact, receipt, attempt);
  }

  private async confirmReceipt(
    artifact: CandidateBatchV5Artifact,
    receipt: ethers.TransactionReceipt,
    attempts: number,
  ): Promise<void> {
    const batchNumber = BigInt(artifact.header.header.batchNumber);
    if (receipt.status !== 1) {
      await this.repository.transitionLifecycle({
        epochId: this.config.settlement.epochId,
        batchNumber,
        nextState: 'FAILED_FATAL',
        failureCode: 'RECEIPT_STATUS_ZERO',
        failureReason: 'Candidate batch transaction reverted on L1',
        l1BlockNumber: BigInt(receipt.blockNumber),
        l1BlockHash: receipt.blockHash,
        attempts,
      });
      throw new Error(`Candidate batch ${batchNumber} reverted on L1`);
    }
    await this.repository.transitionLifecycle({
      epochId: this.config.settlement.epochId,
      batchNumber,
      nextState: 'MINED',
      l1BlockNumber: BigInt(receipt.blockNumber),
      l1BlockHash: receipt.blockHash,
      confirmations: 1,
      attempts,
    });

    const confirmations = await this.waitForConfirmations(receipt);
    const record = await this.readBatchRecord(batchNumber);
    if (record.headerHash !== artifact.header.headerHash.toLowerCase()) {
      throw new Error(`Accepted L1 batch ${batchNumber} header hash does not match submitted artifact`);
    }
    await this.persistConfirmedBundle(batchNumber, receipt);
    await this.repository.transitionLifecycle({
      epochId: this.config.settlement.epochId,
      batchNumber,
      nextState: 'CONFIRMED',
      l1BlockNumber: BigInt(receipt.blockNumber),
      l1BlockHash: receipt.blockHash,
      confirmations,
      attempts,
    });
    logService('CANDIDATE-BATCH-V5', 'Blob batch confirmed; independent beacon verification pending', {
      epochId: this.config.settlement.epochId,
      batchNumber: batchNumber.toString(),
      txHash: receipt.hash,
      l1BlockNumber: receipt.blockNumber,
      confirmations,
      headerHash: artifact.header.headerHash,
      blobCount: artifact.blob.blobVersionedHashes.length,
    });
  }

  private async reconcileLifecycles(): Promise<void> {
    const lifecycles = await this.repository.getUnfinishedLifecycle(this.config.settlement.epochId);
    for (const lifecycle of lifecycles) {
      if (lifecycle.state === 'CREATED' || lifecycle.state === 'FAILED_RETRYABLE') continue;
      if (lifecycle.state === 'SIGNED' && !lifecycle.rawSignedTransaction) {
        await this.repository.transitionLifecycle({
          epochId: lifecycle.epochId,
          batchNumber: lifecycle.batchNumber,
          nextState: 'FAILED_FATAL',
          failureCode: 'SIGNED_BYTES_MISSING',
          failureReason: 'Persisted SIGNED lifecycle has no durable raw transaction bytes',
          attempts: lifecycle.attempts,
        });
        continue;
      }
      if (lifecycle.state === 'SIGNED' && lifecycle.rawSignedTransaction) {
        const txHash = lifecycle.txHash || ethers.Transaction.from(lifecycle.rawSignedTransaction).hash;
        if (!txHash) throw new Error('Persisted signed candidate transaction has no hash');
        try {
          await this.l1Provider.broadcastTransaction(lifecycle.rawSignedTransaction);
        } catch (error) {
          if (!isAlreadyKnown(error)) {
            await this.repository.transitionLifecycle({
              epochId: lifecycle.epochId,
              batchNumber: lifecycle.batchNumber,
              nextState: 'FAILED_RETRYABLE',
              failureCode: 'REBROADCAST',
              failureReason: errorMessage(error),
              attempts: lifecycle.attempts,
            });
            continue;
          }
        }
        await this.repository.transitionLifecycle({
          epochId: lifecycle.epochId,
          batchNumber: lifecycle.batchNumber,
          nextState: 'SENT',
          txHash,
          attempts: lifecycle.attempts,
        });
        continue;
      }
      if (!lifecycle.txHash) {
        await this.repository.transitionLifecycle({
          epochId: lifecycle.epochId,
          batchNumber: lifecycle.batchNumber,
          nextState: 'FAILED_FATAL',
          failureCode: 'TX_HASH_MISSING',
          failureReason: `Persisted ${lifecycle.state} lifecycle has no transaction hash`,
          attempts: lifecycle.attempts,
        });
        continue;
      }
      const receipt = await this.l1Provider.getTransactionReceipt(lifecycle.txHash);
      if (receipt) {
        if (receipt.status !== 1) {
          await this.repository.transitionLifecycle({
            epochId: lifecycle.epochId,
            batchNumber: lifecycle.batchNumber,
            nextState: 'FAILED_FATAL',
            failureCode: 'RECEIPT_STATUS_ZERO',
            failureReason: 'Persisted candidate transaction reverted on L1',
            l1BlockNumber: BigInt(receipt.blockNumber),
            l1BlockHash: receipt.blockHash,
            attempts: lifecycle.attempts,
          });
          continue;
        }
        const canonical = await this.l1Provider.getBlock(receipt.blockNumber);
        if (!canonical || canonical.hash !== receipt.blockHash) {
          await this.repository.transitionLifecycle({
            epochId: lifecycle.epochId,
            batchNumber: lifecycle.batchNumber,
            nextState: 'FAILED_RETRYABLE',
            failureCode: 'L1_REORG',
            failureReason: 'Candidate transaction receipt is no longer in the canonical L1 block',
            attempts: lifecycle.attempts,
          });
          continue;
        }
        if (lifecycle.state === 'SIGNED') {
          await this.repository.transitionLifecycle({
            epochId: lifecycle.epochId,
            batchNumber: lifecycle.batchNumber,
            nextState: 'SENT',
            txHash: lifecycle.txHash,
            attempts: lifecycle.attempts,
          });
        }
        if (lifecycle.state === 'SIGNED' || lifecycle.state === 'SENT') {
          await this.repository.transitionLifecycle({
            epochId: lifecycle.epochId,
            batchNumber: lifecycle.batchNumber,
            nextState: 'MINED',
            l1BlockNumber: BigInt(receipt.blockNumber),
            l1BlockHash: receipt.blockHash,
            confirmations: 1,
            attempts: lifecycle.attempts,
          });
        }
        const head = await this.l1Provider.getBlockNumber();
        const confirmations = Math.max(0, head - receipt.blockNumber + 1);
        if (confirmations >= this.config.settlement.confirmations) {
          await this.persistConfirmedBundle(lifecycle.batchNumber, receipt);
          if (lifecycle.state !== 'CONFIRMED') {
            await this.repository.transitionLifecycle({
              epochId: lifecycle.epochId,
              batchNumber: lifecycle.batchNumber,
              nextState: 'CONFIRMED',
              l1BlockNumber: BigInt(receipt.blockNumber),
              l1BlockHash: receipt.blockHash,
              confirmations,
              attempts: lifecycle.attempts,
            });
          }
        }
        continue;
      }
      if (lifecycle.state === 'MINED' || lifecycle.state === 'CONFIRMED') {
        await this.repository.transitionLifecycle({
          epochId: lifecycle.epochId,
          batchNumber: lifecycle.batchNumber,
          nextState: 'FAILED_RETRYABLE',
          failureCode: 'L1_REORG',
          failureReason: 'Previously mined candidate transaction receipt disappeared',
          attempts: lifecycle.attempts,
        });
        continue;
      }
      if (lifecycle.state === 'SENT') {
        const pending = await this.l1Provider.getTransaction(lifecycle.txHash);
        const age = lifecycle.lastBroadcastAt ? Date.now() - lifecycle.lastBroadcastAt.getTime() : 0;
        if (!pending || age >= this.config.settlement.pendingTimeoutMs) {
          await this.repository.transitionLifecycle({
            epochId: lifecycle.epochId,
            batchNumber: lifecycle.batchNumber,
            nextState: 'FAILED_RETRYABLE',
            failureCode: pending ? 'PENDING_TIMEOUT' : 'DROPPED',
            failureReason: pending
              ? `Blob transaction remained pending for ${age}ms`
              : 'Blob transaction disappeared from the L1 node',
            attempts: lifecycle.attempts,
          });
        }
      }
    }
  }

  private async readBatchState(): Promise<BatchState> {
    const state = await this.sequencer.latestBatchState();
    return {
      latestBatch: BigInt(state.latestBatch ?? state[0]),
      latestL2Block: BigInt(state.latestL2Block ?? state[1]),
      latestFinalized: BigInt(state.latestFinalized ?? state[2]),
      firstInvalid: BigInt(state.firstInvalid ?? state[3]),
    };
  }

  private async persistConfirmedBundle(
    batchNumber: bigint,
    receipt: ethers.TransactionReceipt,
  ): Promise<void> {
    const bundle = await this.repository.getBuiltArtifactBundle(this.config.settlement.epochId, batchNumber);
    if (!bundle) throw new Error(`Missing durable candidate artifact for confirmed batch ${batchNumber}`);
    const header = typeof bundle.header_json === 'string'
      ? JSON.parse(bundle.header_json)
      : bundle.header_json;
    const blobVersionedHashes = parseStringArray(bundle.blob_versioned_hashes);
    const record = await this.readBatchRecord(batchNumber);
    if (record.headerHash !== String(bundle.header_hash).toLowerCase()) {
      throw new Error(`On-chain candidate batch ${batchNumber} differs from durable artifact`);
    }

    await this.repository.markSubmitted({
      epochId: this.config.settlement.epochId,
      batchNumber,
      txHash: receipt.hash,
      l1BlockNumber: BigInt(receipt.blockNumber),
    });
    const executionFee = receipt.gasUsed * receipt.gasPrice;
    const blobGasUsed = nullableBigInt((receipt as any).blobGasUsed) ?? 0n;
    const blobGasPrice = nullableBigInt((receipt as any).blobGasPrice) ?? 0n;
    await this.repository.saveFeeShadow({
      epochId: this.config.settlement.epochId,
      batchNumber,
      l1TxHash: receipt.hash,
      l1ExecutionFeeWei: executionFee,
      l1BlobFeeWei: blobGasUsed * blobGasPrice,
      transactionCount: Number(header.transactionCount),
      withdrawalCount: Number(header.withdrawalCount),
      codecSize: Number(bundle.codec_size),
      compressedSize: Number(bundle.compressed_size),
    });

    if (!bundle.artifact_manifest_hash) {
      const codecData = Buffer.from(bundle.codec_data);
      const compressedData = Buffer.from(bundle.compressed_data);
      const manifest = await this.artifactStore.publish({
        epochId: this.config.settlement.epochId,
        batchNumber,
        l2StartBlock: BigInt(bundle.l2_start_block),
        l2EndBlock: BigInt(bundle.l2_end_block),
        l1TxHash: receipt.hash,
        chainId: this.config.l1.chainId,
        diamondAddress: this.config.l1.diamondAddress,
        wireHash: String(bundle.codec_hash),
        wireSize: codecData.length,
        codecVersion: 3,
        headerVersion: 5,
        headerHash: String(bundle.header_hash),
        outputRoot: String(bundle.output_root),
        submitCalldata: String(bundle.submit_calldata),
        compressionVersion: 1,
        rawData: codecData,
        compressionAlgorithm: 'zstd',
        compressedData,
        compressedSize: compressedData.length,
        compressionRatio: compressedData.length / codecData.length,
        l1DataAvailability: {
          mode: 'blob',
          daCommitment: String(header.daCommitment),
          daDataHash: String(header.compressedDataHash),
          daByteSize: compressedData.length,
          blobVersionedHashes,
        },
      });
      await this.repository.setArtifactManifestHash({
        epochId: this.config.settlement.epochId,
        batchNumber,
        manifestHash: manifest.manifestHash,
      });
    }
  }

  private async readBatchRecord(batchNumber: bigint): Promise<BatchRecord> {
    const result = await this.sequencer.batchRecord(batchNumber);
    const record = unwrapCandidateBatchRecordResult(result);
    return {
      headerHash: String(record.headerHash ?? record[0]).toLowerCase(),
      postStateRoot: String(record.postStateRoot ?? record[1]).toLowerCase(),
      forcedTransactionsConsumed: BigInt(record.forcedTransactionsConsumed ?? record[13]),
      l2EndBlock: BigInt(record.l2EndBlock ?? record[15]),
      status: Number(record.status ?? record[27]),
      l2EndBlockHash: String(record.l2EndBlockHash ?? record[31]).toLowerCase(),
      l2MessagePasserStorageRoot: String(record.l2MessagePasserStorageRoot ?? record[32]).toLowerCase(),
    };
  }

  private async readConfigSnapshot(batchNumber: bigint): Promise<ConfigSnapshot> {
    const version = BigInt(await this.systemConfig.configVersionForBatch(batchNumber));
    const [snapshot, requiredDaMode, l2ChainId] = await Promise.all([
      this.systemConfig.configForBatch(batchNumber),
      this.systemConfig.requiredDaModeAtVersion(batchNumber, version),
      this.systemConfig.L2_CHAIN_ID(),
    ]);
    if (BigInt(l2ChainId) !== BigInt(this.config.l2.chainId)) throw new Error('SystemConfig L2 chain mismatch');
    const hash = String(snapshot.configHash ?? snapshot[20]).toLowerCase();
    const independentlyReadHash = String(await this.systemConfig.configHashAtVersion(version)).toLowerCase();
    if (hash !== independentlyReadHash) throw new Error('SystemConfig historical snapshot hash mismatch');
    return {
      version,
      hash,
      maximumBlocks: BigInt(snapshot.blocksPerBatch ?? snapshot[15]),
      codecVersion: BigInt(snapshot.batchCodecVersion ?? snapshot[4]),
      compressionVersion: BigInt(snapshot.batchCompressionVersion ?? snapshot[5]),
      requiredDaMode: BigInt(requiredDaMode),
    };
  }

  private async selectRelayer(): Promise<CandidateRelayer> {
    const keys = (process.env.L1_BATCH_PRIVATE_KEYS || '').split(',').map((key) => key.trim()).filter(Boolean);
    if (keys.length === 0) throw new Error('Candidate V5 Blob settlement requires L1_BATCH_PRIVATE_KEYS');
    for (const privateKey of keys) {
      if (!/^(?:0x)?[0-9a-fA-F]{64}$/.test(privateKey)) throw new Error('Invalid L1 batch private key format');
      const normalized = privateKey.startsWith('0x') ? privateKey : `0x${privateKey}`;
      const shared = getSharedL1Signer(this.config.l1.rpcUrl, normalized);
      const wallet = new ethers.Wallet(normalized, this.l1Provider);
      const address = await wallet.getAddress();
      if (await this.sequencer.isProposer(address)) return { privateKey: normalized, address, key: shared.key, wallet };
    }
    throw new Error('No configured L1 batch signer is an authorized candidate proposer');
  }

  private assertCheckpointConfiguration(checkpoint: HardforkCheckpoint): void {
    const expected = this.config.settlement;
    if (checkpoint.epochId !== expected.epochId) throw new Error('Checkpoint epoch does not match configuration');
    if (BigInt(checkpoint.postFork.activationL2Block) !== expected.activationL2Block) {
      throw new Error('Checkpoint activation block does not match configuration');
    }
    if (checkpointFirstRuleL2Block(checkpoint) !== firstRuleL2Block(expected.activationL2Block)) {
      throw new Error('Checkpoint first rule-active block does not match configuration');
    }
    if (checkpointL2Anchor(checkpoint).l2ChainId !== BigInt(this.config.l2.chainId)) {
      throw new Error('Checkpoint L2 chain mismatch');
    }
    if (BigInt(checkpoint.postFork.l1ChainId) !== BigInt(this.config.l1.chainId)) throw new Error('Checkpoint L1 chain mismatch');
    assertSameAddress(checkpoint.postFork.settlementContract, this.config.l1.diamondAddress, 'settlement');
    assertSameAddress(checkpoint.postFork.systemConfig, expected.systemConfigAddress!, 'SystemConfig');
    assertSameAddress(checkpoint.postFork.l2Bridge, this.config.l2.contracts.bridge, 'L2 bridge');
    assertSameAddress(checkpoint.postFork.l2MessagePasser, expected.l2MessagePasserAddress!, 'message passer');
    if (BigInt(checkpoint.l1Origin.scanStartL1Block) !== this.config.l1Origin.scanStartL1Block) {
      throw new Error('Checkpoint L1-origin scan start does not match configuration');
    }
    if (checkpoint.l1Origin.scanStartL1ParentHash.toLowerCase() !== this.config.l1Origin.anchorL1BlockHash.toLowerCase()) {
      throw new Error('Checkpoint L1-origin parent anchor does not match configuration');
    }
    if (BigInt(checkpoint.l1Origin.forcedQueueStart) !== this.config.l1Origin.forcedQueueStart) {
      throw new Error('Checkpoint forced-queue start does not match configuration');
    }
    if (checkpoint.l1Origin.previousDepositSource !== null) {
      throw new Error('Fresh candidate settlement does not permit a legacy deposit cursor');
    }
  }

  private async assertCheckpointSystemConfigAnchor(checkpoint: HardforkCheckpoint): Promise<void> {
    const version = BigInt(checkpoint.postFork.systemConfigVersion);
    const actualHash = String(await this.systemConfig.configHashAtVersion(version)).toLowerCase();
    if (actualHash !== checkpoint.postFork.systemConfigHash.toLowerCase()) {
      throw new Error('Checkpoint SystemConfig version/hash is not canonical on L1');
    }
  }

  private assertGenesisAnchor(
    state: BatchState,
    genesis: BatchRecord,
    checkpoint: HardforkCheckpoint,
  ): void {
    const anchor = checkpointL2Anchor(checkpoint);
    if (state.latestBatch === 0n && state.latestL2Block !== anchor.blockNumber) {
      throw new Error('Candidate latest L2 anchor mismatch');
    }
    if (genesis.l2EndBlock !== anchor.blockNumber) throw new Error('Candidate batch zero anchor block mismatch');
    if (genesis.postStateRoot !== anchor.stateRoot) {
      throw new Error('Candidate batch zero state root does not match signed checkpoint');
    }
    if (genesis.l2EndBlockHash !== anchor.blockHash) {
      throw new Error('Candidate batch zero block hash does not match signed checkpoint');
    }
    if (genesis.l2MessagePasserStorageRoot !== checkpoint.postFork.l2MessagePasserStorageRoot.toLowerCase()) {
      throw new Error('Candidate batch zero message-passer root does not match signed checkpoint');
    }
  }

  private async dynamicFees(attempt: number): Promise<{
    maxFeePerGas: bigint;
    maxPriorityFeePerGas: bigint;
    maxFeePerBlobGas: bigint;
  }> {
    const [block, feeData, blobBaseRaw] = await Promise.all([
      this.l1Provider.getBlock('latest'),
      this.l1Provider.getFeeData(),
      this.l1Provider.send('eth_blobBaseFee', []),
    ]);
    if (!block?.baseFeePerGas) throw new Error('L1 RPC did not return a base fee');
    const blobBaseFee = rpcQuantity(blobBaseRaw, 'eth_blobBaseFee');
    const bumpBps = powBps(11_250n, attempt - 1);
    const priorityFloor = ethers.parseUnits(process.env.L1_TX_MIN_PRIORITY_FEE_GWEI || '1', 'gwei');
    const priorityCap = ethers.parseUnits(process.env.L1_TX_PRIORITY_FEE_CAP_GWEI || '5', 'gwei');
    const maxFeeCap = ethers.parseUnits(process.env.L1_TX_MAX_FEE_CAP_GWEI || '150', 'gwei');
    const blobFeeCap = ethers.parseUnits(process.env.L1_BLOB_MAX_FEE_CAP_GWEI || '150', 'gwei');
    const priority = minBigInt(maxBigInt(feeData.maxPriorityFeePerGas ?? 0n, priorityFloor) * bumpBps / 10_000n, priorityCap);
    const baseMultiplier = BigInt(process.env.L1_TX_BASE_FEE_MULTIPLIER_BPS || '25000');
    const blobMultiplier = BigInt(process.env.L1_BLOB_BASE_FEE_MULTIPLIER_BPS || '25000');
    const maxFee = (block.baseFeePerGas * baseMultiplier / 10_000n + priority) * bumpBps / 10_000n;
    const maxBlobFee = blobBaseFee * blobMultiplier / 10_000n * bumpBps / 10_000n;
    if (maxFee > maxFeeCap || maxBlobFee > blobFeeCap) {
      throw new Error(`Dynamic L1 fee exceeds configured cap execution=${maxFee} blob=${maxBlobFee}`);
    }
    return { maxFeePerGas: maxFee, maxPriorityFeePerGas: priority, maxFeePerBlobGas: maxBlobFee };
  }

  private async waitForReceipt(txHash: string): Promise<ethers.TransactionReceipt | null> {
    const deadline = Date.now() + this.config.settlement.receiptTimeoutMs;
    while (Date.now() < deadline) {
      const receipt = await this.l1Provider.getTransactionReceipt(txHash);
      if (receipt) return receipt;
      await sleep(Math.min(4_000, this.config.settlement.pollIntervalMs));
    }
    return null;
  }

  private async waitForConfirmations(receipt: ethers.TransactionReceipt): Promise<number> {
    while (true) {
      const canonical = await this.l1Provider.getBlock(receipt.blockNumber);
      if (!canonical || canonical.hash !== receipt.blockHash) throw new Error('Candidate receipt was reorged before confirmation');
      const head = await this.l1Provider.getBlockNumber();
      const confirmations = head - receipt.blockNumber + 1;
      if (confirmations >= this.config.settlement.confirmations) return confirmations;
      await sleep(Math.min(6_000, this.config.settlement.pollIntervalMs));
    }
  }

  private async failLifecycle(
    current: CandidateBlobLifecycleRecord | null,
    batchNumber: bigint,
    attempts: number,
    code: string,
    error: unknown,
    fatal: boolean,
    nonce: bigint,
  ): Promise<void> {
    const state = fatal || attempts >= this.config.settlement.maxAttempts ? 'FAILED_FATAL' : 'FAILED_RETRYABLE';
    await this.repository.transitionLifecycle({
      epochId: this.config.settlement.epochId,
      batchNumber,
      nextState: state,
      signerAddress: current?.signerAddress ?? this.relayer?.address ?? null,
      nonce: current?.nonce ?? nonce,
      attempts,
      failureCode: code,
      failureReason: errorMessage(error),
    });
  }
}

function assertSealMatchesSchedule(
  seal: CandidateBatchSealRecord,
  expectedStart: bigint,
  snapshot: ConfigSnapshot,
): void {
  if (
    seal.l2StartBlock !== expectedStart
    || seal.l2EndBlock < expectedStart
    || seal.l2EndBlock >= expectedStart + snapshot.maximumBlocks
    || seal.configVersion !== snapshot.version
    || seal.configHash !== snapshot.hash
  ) {
    throw new Error(`Candidate batch ${seal.batchNumber} seal differs from authenticated settlement schedule`);
  }
}

function assertArtifactMatchesSeal(
  artifact: CandidateBatchV5Artifact,
  seal: CandidateBatchSealRecord,
): void {
  const codecHash = ethers.keccak256(artifact.codec.data).toLowerCase();
  const compressedHash = ethers.keccak256(artifact.compression.data).toLowerCase();
  if (
    artifact.header.headerHash.toLowerCase() !== seal.expectedHeaderHash
    || codecHash !== seal.expectedCodecHash
    || compressedHash !== seal.expectedCompressedHash
    || artifact.codec.data.length !== seal.expectedCodecSize
    || artifact.compression.data.length !== seal.expectedCompressedSize
    || artifact.blob.blobVersionedHashes.length !== seal.expectedBlobCount
  ) {
    throw new Error(
      `Canonical candidate artifact for batch ${seal.batchNumber} differs from its pre-canonical seal`,
    );
  }
}

function serializableTransactionRequest(
  request: ethers.TransactionRequest,
  blobVersionedHashes: readonly string[],
): Record<string, unknown> {
  return {
    type: 3,
    chainId: String(request.chainId),
    nonce: String(request.nonce),
    to: request.to,
    value: String(request.value ?? 0),
    gasLimit: String(request.gasLimit),
    maxFeePerGas: String(request.maxFeePerGas),
    maxPriorityFeePerGas: String(request.maxPriorityFeePerGas),
    maxFeePerBlobGas: String(request.maxFeePerBlobGas),
    data: request.data,
    blobVersionedHashes,
  };
}

function rpcQuantity(value: unknown, field: string): bigint {
  if (typeof value !== 'string' || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value)) {
    throw new Error(`${field} returned a non-canonical quantity`);
  }
  return BigInt(value);
}

function nullableBigInt(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  return BigInt(value as any);
}

function parseStringArray(value: unknown): string[] {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string')) {
    throw new Error('Invalid durable candidate blob hash array');
  }
  return parsed.map((entry) => {
    if (!ethers.isHexString(entry, 32)) throw new Error(`Invalid durable blob versioned hash ${entry}`);
    return entry.toLowerCase();
  });
}

function safeNumber(value: bigint, field: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`${field} exceeds JavaScript safe integer range`);
  return parsed;
}

function powBps(base: bigint, exponent: number): bigint {
  let result = 10_000n;
  for (let index = 0; index < exponent; index += 1) result = result * base / 10_000n;
  return result;
}

function minBigInt(left: bigint, right: bigint): bigint {
  return left < right ? left : right;
}

function maxBigInt(left: bigint, right: bigint): bigint {
  return left > right ? left : right;
}

function assertSameAddress(left: string, right: string, field: string): void {
  if (ethers.getAddress(left) !== ethers.getAddress(right)) throw new Error(`Checkpoint ${field} address mismatch`);
}

function isAlreadyKnown(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  return message.includes('already known') || message.includes('known transaction');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export const candidateSequencerAbi = CANDIDATE_SEQUENCER_ABI;
export const candidateSystemConfigAbi = SYSTEM_CONFIG_ABI;
