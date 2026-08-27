import { ethers } from 'ethers';
import { Config } from '../types';
import {
  CandidateBatchFitCheckRecord,
  CandidateBatchSealRecord,
  CandidateSettlementRepository,
} from '../database/candidate-settlement.repository';
import { L1OriginRepository } from '../database/l1-origin.repository';
import {
  CandidateBatchV5Artifact,
  CandidateBatchV5Builder,
  NativeBatchHeaderV5,
  isCandidateBatchCapacityError,
  toBlockMetadataMap,
  toPreparedBlockMetadata,
} from './candidate-batch-v5-builder';
import { PreparedL1OriginPayload } from './l1-origin-derivation.service';
import {
  ExecutionPayloadV3,
  TeQoinPayloadPreview,
} from '../engine/engine-api-client';
import {
  CANDIDATE_SEQUENCER_ABI,
  unwrapCandidateBatchRecordResult,
} from './candidate-settlement-abi';
import { firstRuleL2Block } from './testnet-hardfork-activation';

interface ParentBatchRecord {
  headerHash: string;
  postStateRoot: string;
  forcedTransactionsConsumed: bigint;
}

interface ArtifactBuilder {
  build(context: Parameters<CandidateBatchV5Builder['build']>[0]): Promise<CandidateBatchV5Artifact>;
}

export class CandidateBatchProductionBlockedError extends Error {
  constructor(readonly seal: CandidateBatchSealRecord) {
    super(
      `Candidate batch ${seal.batchNumber} is sealed at L2 block ${seal.l2EndBlock} `
      + 'and must be confirmed on L1 before production can continue',
    );
    this.name = 'CandidateBatchProductionBlockedError';
  }
}

export class CandidateSingleBlockCapacityError extends Error {
  constructor(readonly violation: string, readonly blockNumber: bigint) {
    super(
      `L2 block ${blockNumber} cannot fit an empty Codec V3/Blob batch: ${violation}; `
      + 'the payload was not canonicalized',
    );
    this.name = 'CandidateSingleBlockCapacityError';
  }
}

/**
 * Enforces the pre-canonical batch-capacity seal from COMMITMENTS.md section
 * 11.6. A tentative Engine payload is encoded and compressed with the same
 * Rust/KZG path used for L1 settlement before it can become canonical.
 */
export class CandidateBatchSealCoordinator {
  private readonly epochId: string;
  private readonly settlementInterface = new ethers.Interface(CANDIDATE_SEQUENCER_ABI);
  private ownedL1Provider: ethers.JsonRpcProvider | null = null;

  constructor(
    private readonly config: Config,
    private readonly l1Provider: { send(method: string, params: unknown[]): Promise<unknown> },
    private readonly originRepository: L1OriginRepository,
    private readonly repository: CandidateSettlementRepository,
    private readonly builder: ArtifactBuilder,
    private readonly parentBatchReader?: (
      batchNumber: bigint,
      l1BlockNumber: bigint,
    ) => Promise<ParentBatchRecord>,
  ) {
    if (config.settlement.mode !== 'candidate-v5-blob') {
      throw new Error('Candidate batch sealing is authoritative only in candidate-v5-blob mode');
    }
    this.epochId = config.settlement.epochId;
  }

  static create(config: Config, l2Provider: ethers.JsonRpcProvider): CandidateBatchSealCoordinator {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const native = require(config.settlement.nativeCorePath) as NativeBatchHeaderV5;
    const l1Provider = new ethers.JsonRpcProvider(config.l1.rpcUrl);
    const coordinator = new CandidateBatchSealCoordinator(
      config,
      l1Provider,
      new L1OriginRepository(),
      new CandidateSettlementRepository(),
      new CandidateBatchV5Builder(l2Provider, native),
    );
    coordinator.ownedL1Provider = l1Provider;
    return coordinator;
  }

  async close(): Promise<void> {
    await this.ownedL1Provider?.destroy();
    this.ownedL1Provider = null;
  }

  async assertProductionMayContinue(l2Head: bigint): Promise<void> {
    const seal = await this.repository.getUnreleasedSealAtHead(this.epochId, l2Head);
    if (seal) throw new CandidateBatchProductionBlockedError(seal);
  }

  async assessTentativePayload(
    prepared: PreparedL1OriginPayload,
    preview: TeQoinPayloadPreview,
  ): Promise<CandidateBatchFitCheckRecord> {
    const blockNumber = prepared.l2BlockNumber;
    const batchNumber = canonicalBigInt(prepared.consensusContext.batchNumber, 'batchNumber');
    const batchStart = canonicalBigInt(prepared.consensusContext.batchStartL2Block, 'batchStartL2Block');
    const maximumBlocks = canonicalBigInt(prepared.consensusContext.blocksPerBatch, 'blocksPerBatch');
    if (blockNumber < batchStart || blockNumber >= batchStart + maximumBlocks) {
      throw new Error('Tentative payload lies outside its authenticated SystemConfig batch range');
    }
    const parent = await this.readParentBatch(batchNumber - 1n, prepared.l1OriginNumber);
    const prior = blockNumber === batchStart
      ? []
      : await this.originRepository.getIncludedBlocks(batchStart, blockNumber - 1n);
    const metadata = toBlockMetadataMap(prior);
    metadata.set(
      blockNumber,
      toPreparedBlockMetadata(prepared, preview.forcedExecutionResults),
    );

    try {
      const artifact = await this.builder.build({
        l2ChainId: BigInt(this.config.l2.chainId),
        l1ChainId: BigInt(this.config.l1.chainId),
        settlementContract: this.config.l1.diamondAddress,
        l2Bridge: this.config.l2.contracts.bridge,
        l2MessagePasser: this.config.settlement.l2MessagePasserAddress!,
        batchNumber,
        l2StartBlock: batchStart,
        l2EndBlock: blockNumber,
        configVersion: canonicalBigInt(prepared.consensusContext.configVersion, 'configVersion'),
        configHash: requireHash(prepared.consensusContext.configHash, 'configHash'),
        forcedQueueStart: parent.forcedTransactionsConsumed,
        blockMetadata: metadata,
        parentBatchHash: parent.headerHash,
        blockOverrides: new Map([[blockNumber, previewToBlockData(preview)]]),
        terminalMessagePasserProof: {
          blockNumber,
          blockHash: preview.executionPayload.blockHash,
          stateRoot: preview.executionPayload.stateRoot,
          storageRoot: preview.messagePasserStorageRoot,
        },
      });
      if (artifact.codec.agreedPreStateRoot.toLowerCase() !== parent.postStateRoot) {
        throw new Error('Tentative candidate batch pre-state does not match accepted parent batch');
      }
      const fit = artifactToFitCheck(this.epochId, prepared, artifact);
      await this.repository.savePrecanonicalFitCheck(fit);
      return fit;
    } catch (error) {
      if (!isCandidateBatchCapacityError(error)) throw error;
      const violation = normalizeCapacityViolation(error.violation);
      if (blockNumber === batchStart) {
        throw new CandidateSingleBlockCapacityError(violation, blockNumber);
      }
      const previous = await this.repository.getFitCheck(this.epochId, batchNumber, blockNumber - 1n);
      if (!previous || !previous.canonicalized) {
        throw new Error(
          `Cannot safely seal batch ${batchNumber}: canonical fit check for block ${blockNumber - 1n} is missing`,
        );
      }
      const seal = await this.repository.sealBatch({
        epochId: this.epochId,
        batchNumber,
        l2StartBlock: batchStart,
        l2EndBlock: blockNumber - 1n,
        configVersion: previous.configVersion,
        configHash: previous.configHash,
        reason: `CAPACITY_${violation}`,
      });
      throw new CandidateBatchProductionBlockedError(seal);
    }
  }

  async markCanonical(
    prepared: PreparedL1OriginPayload,
    payload: ExecutionPayloadV3,
  ): Promise<CandidateBatchFitCheckRecord> {
    const batchNumber = canonicalBigInt(prepared.consensusContext.batchNumber, 'batchNumber');
    const batchStart = canonicalBigInt(prepared.consensusContext.batchStartL2Block, 'batchStartL2Block');
    const fit = await this.repository.markFitCheckCanonical({
      epochId: this.epochId,
      batchNumber,
      l2EndBlock: prepared.l2BlockNumber,
      blockHash: payload.blockHash,
    });
    const maximumBlocks = canonicalBigInt(prepared.consensusContext.blocksPerBatch, 'blocksPerBatch');
    const blockCount = prepared.l2BlockNumber - batchStart + 1n;
    if (blockCount > maximumBlocks) {
      throw new Error(`Canonical batch ${batchNumber} exceeded its authenticated block ceiling`);
    }
    if (blockCount === maximumBlocks) {
      await this.repository.sealBatch({
        epochId: this.epochId,
        batchNumber,
        l2StartBlock: batchStart,
        l2EndBlock: prepared.l2BlockNumber,
        configVersion: fit.configVersion,
        configHash: fit.configHash,
        reason: 'MAX_BLOCKS',
      });
    }
    return fit;
  }

  async reconcileCanonicalHead(l2Head: bigint, blockHash: string): Promise<void> {
    if (l2Head < firstRuleL2Block(this.config.settlement.activationL2Block)) return;
    const fit = await this.repository.getFitCheckByBlock(this.epochId, l2Head);
    if (!fit) {
      throw new Error(`Canonical post-fork L2 head ${l2Head} has no pre-canonical fit check`);
    }
    if (fit.blockHash !== requireHash(blockHash, 'canonical head hash')) {
      throw new Error(`Canonical L2 head ${l2Head} differs from its durable fit check`);
    }
    const canonical = await this.repository.markFitCheckCanonical({
      epochId: this.epochId,
      batchNumber: fit.batchNumber,
      l2EndBlock: l2Head,
      blockHash,
    });
    const blockCount = canonical.l2EndBlock - canonical.l2StartBlock + 1n;
    const included = await this.originRepository.getIncludedBlock(l2Head);
    if (!included) throw new Error(`Canonical candidate head ${l2Head} has no L1-origin metadata`);
    const maximumBlocks = canonicalBigInt(included.consensusContext.blocksPerBatch, 'blocksPerBatch');
    if (blockCount > maximumBlocks) {
      throw new Error('Canonical candidate head exceeds its authenticated batch block ceiling');
    }
    if (blockCount === maximumBlocks) {
      await this.repository.sealBatch({
        epochId: this.epochId,
        batchNumber: canonical.batchNumber,
        l2StartBlock: canonical.l2StartBlock,
        l2EndBlock: canonical.l2EndBlock,
        configVersion: canonical.configVersion,
        configHash: canonical.configHash,
        reason: 'MAX_BLOCKS',
      });
    }
  }

  private async readParentBatch(batchNumber: bigint, l1BlockNumber: bigint): Promise<ParentBatchRecord> {
    if (batchNumber < 0n) throw new Error('Candidate parent batch number cannot be negative');
    if (this.parentBatchReader) return this.parentBatchReader(batchNumber, l1BlockNumber);
    const data = this.settlementInterface.encodeFunctionData('batchRecord', [batchNumber]);
    const raw = await this.l1Provider.send('eth_call', [
      { to: this.config.l1.diamondAddress, data },
      toQuantity(l1BlockNumber),
    ]);
    if (typeof raw !== 'string') throw new Error('Candidate parent batch call returned non-hex data');
    const decoded = this.settlementInterface.decodeFunctionResult('batchRecord', raw);
    const result = unwrapCandidateBatchRecordResult(decoded);
    return {
      headerHash: requireHash(String(result.headerHash), 'parent.headerHash'),
      postStateRoot: requireHash(String(result.postStateRoot), 'parent.postStateRoot'),
      forcedTransactionsConsumed: BigInt(result.forcedTransactionsConsumed),
    };
  }
}

function artifactToFitCheck(
  epochId: string,
  prepared: PreparedL1OriginPayload,
  artifact: CandidateBatchV5Artifact,
): CandidateBatchFitCheckRecord {
  return {
    epochId,
    batchNumber: canonicalBigInt(prepared.consensusContext.batchNumber, 'batchNumber'),
    l2StartBlock: canonicalBigInt(prepared.consensusContext.batchStartL2Block, 'batchStartL2Block'),
    l2EndBlock: prepared.l2BlockNumber,
    blockHash: artifact.codec.summary.terminalBlockHash.toLowerCase(),
    configVersion: canonicalBigInt(prepared.consensusContext.configVersion, 'configVersion'),
    configHash: requireHash(prepared.consensusContext.configHash, 'configHash'),
    headerHash: requireHash(artifact.header.headerHash, 'headerHash'),
    codecHash: ethers.keccak256(artifact.codec.data).toLowerCase(),
    compressedHash: ethers.keccak256(artifact.compression.data).toLowerCase(),
    codecSize: artifact.codec.data.length,
    compressedSize: artifact.compression.data.length,
    blobCount: artifact.blob.blobVersionedHashes.length,
    canonicalized: false,
    canonicalizedAt: null,
  };
}

function previewToBlockData(preview: TeQoinPayloadPreview) {
  const payload = preview.executionPayload;
  if (preview.receipts.length !== payload.transactions.length) {
    throw new Error('Tentative Engine preview receipt count does not match its transaction count');
  }
  return {
    rpcBlock: {
      number: payload.blockNumber,
      hash: payload.blockHash,
      parentHash: payload.parentHash,
      stateRoot: payload.stateRoot,
      transactionsRoot: requireHash(preview.transactionsRoot, 'preview.transactionsRoot'),
      receiptsRoot: payload.receiptsRoot,
      logsBloom: payload.logsBloom,
      miner: payload.feeRecipient,
      gasLimit: payload.gasLimit,
      gasUsed: payload.gasUsed,
      timestamp: payload.timestamp,
      baseFeePerGas: payload.baseFeePerGas,
      prevRandao: payload.prevRandao,
      extraData: payload.extraData,
      parentBeaconBlockRoot: requireHash(preview.parentBeaconBlockRoot, 'preview.parentBeaconBlockRoot'),
      transactions: payload.transactions.map((raw) => ethers.keccak256(raw).toLowerCase()),
    },
    rawTransactions: payload.transactions,
    receipts: preview.receipts,
  };
}

function canonicalBigInt(value: string, field: string): bigint {
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) throw new Error(`${field} is not a canonical decimal`);
  return BigInt(value);
}

function normalizeCapacityViolation(value: string): string {
  if (!/^[A-Z][A-Z0-9_]{0,48}$/.test(value)) throw new Error(`Invalid capacity violation ${value}`);
  return value;
}

function requireHash(value: string, field: string): string {
  if (!ethers.isHexString(value, 32) || value === ethers.ZeroHash) {
    throw new Error(`${field} must be a non-zero bytes32`);
  }
  return value.toLowerCase();
}

function toQuantity(value: bigint): string {
  if (value < 0n) throw new Error('JSON-RPC quantity cannot be negative');
  return `0x${value.toString(16)}`;
}
