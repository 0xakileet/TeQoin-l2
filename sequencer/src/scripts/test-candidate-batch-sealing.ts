import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { Config } from '../types';
import {
  CandidateBatchFitCheckRecord,
  CandidateBatchSealRecord,
} from '../database/candidate-settlement.repository';
import { IncludedOriginBlock } from '../database/l1-origin.repository';
import {
  CandidateBatchProductionBlockedError,
  CandidateBatchSealCoordinator,
  CandidateSingleBlockCapacityError,
} from '../services/candidate-batch-seal-coordinator';
import { CandidateBatchV5Artifact } from '../services/candidate-batch-v5-builder';
import { FaultProofBatchCapacityError } from '../services/fault-proof-batch-v3-builder';
import { PreparedL1OriginPayload } from '../services/l1-origin-derivation.service';
import { TeQoinPayloadPreview } from '../engine/engine-api-client';

class MemorySettlementRepository {
  readonly fits = new Map<string, CandidateBatchFitCheckRecord>();
  readonly seals = new Map<string, CandidateBatchSealRecord>();

  async savePrecanonicalFitCheck(input: CandidateBatchFitCheckRecord): Promise<void> {
    const key = fitKey(input.batchNumber, input.l2EndBlock);
    const current = this.fits.get(key);
    if (current?.canonicalized && !sameFit(current, input)) throw new Error('canonical fit changed');
    this.fits.set(key, current?.canonicalized ? current : { ...input });
  }

  async getFitCheck(_epoch: string, batch: bigint, end: bigint) {
    return this.fits.get(fitKey(batch, end)) ?? null;
  }

  async getFitCheckByBlock(_epoch: string, end: bigint) {
    return [...this.fits.values()].find((fit) => fit.l2EndBlock === end) ?? null;
  }

  async markFitCheckCanonical(input: {
    epochId: string;
    batchNumber: bigint;
    l2EndBlock: bigint;
    blockHash: string;
  }) {
    const key = fitKey(input.batchNumber, input.l2EndBlock);
    const current = this.fits.get(key);
    if (!current || current.blockHash !== input.blockHash.toLowerCase()) throw new Error('missing fit');
    const canonical = { ...current, canonicalized: true, canonicalizedAt: new Date() };
    this.fits.set(key, canonical);
    return canonical;
  }

  async sealBatch(input: {
    epochId: string;
    batchNumber: bigint;
    l2StartBlock: bigint;
    l2EndBlock: bigint;
    configVersion: bigint;
    configHash: string;
    reason: string;
  }) {
    const fit = this.fits.get(fitKey(input.batchNumber, input.l2EndBlock));
    if (!fit?.canonicalized) throw new Error('seal lacks canonical fit');
    const key = input.batchNumber.toString();
    const current = this.seals.get(key);
    if (current) return current;
    const seal: CandidateBatchSealRecord = {
      epochId: input.epochId,
      batchNumber: input.batchNumber,
      l2StartBlock: input.l2StartBlock,
      l2EndBlock: input.l2EndBlock,
      configVersion: input.configVersion,
      configHash: input.configHash,
      reason: input.reason,
      expectedHeaderHash: fit.headerHash,
      expectedCodecHash: fit.codecHash,
      expectedCompressedHash: fit.compressedHash,
      expectedCodecSize: fit.codecSize,
      expectedCompressedSize: fit.compressedSize,
      expectedBlobCount: fit.blobCount,
      releasedAt: null,
      releaseL1TxHash: null,
    };
    this.seals.set(key, seal);
    return seal;
  }

  async getUnreleasedSealAtHead(_epoch: string, head: bigint) {
    return [...this.seals.values()]
      .filter((seal) => seal.l2EndBlock <= head && !seal.releasedAt)
      .sort((left, right) => left.l2EndBlock < right.l2EndBlock ? -1 : 1)[0] ?? null;
  }
}

class MemoryOriginRepository {
  readonly included = new Map<bigint, IncludedOriginBlock>();

  async getIncludedBlocks(start: bigint, end: bigint): Promise<IncludedOriginBlock[]> {
    const result: IncludedOriginBlock[] = [];
    for (let block = start; block <= end; block += 1n) {
      const record = this.included.get(block);
      if (!record) throw new Error(`missing included ${block}`);
      result.push(record);
    }
    return result;
  }

  async getIncludedBlock(block: bigint): Promise<IncludedOriginBlock | null> {
    return this.included.get(block) ?? null;
  }
}

class StubBuilder {
  capacityViolation: string | null = null;

  async build(context: any): Promise<CandidateBatchV5Artifact> {
    if (this.capacityViolation) {
      throw new FaultProofBatchCapacityError(this.capacityViolation, {
        blockCount: Number(BigInt(context.l2EndBlock) - BigInt(context.l2StartBlock) + 1n),
        transactionCount: 60_001,
        depositCount: 0,
        forcedCallCount: 0,
        withdrawalCount: 0,
        uncompressedSize: null,
      });
    }
    const terminal = context.blockOverrides.get(context.l2EndBlock).rpcBlock;
    const codec = Buffer.from(`codec-${context.batchNumber}-${context.l2EndBlock}`);
    const compressed = Buffer.from(`zstd-${context.batchNumber}-${context.l2EndBlock}`);
    return {
      codec: {
        data: codec,
        summary: { terminalBlockHash: terminal.hash },
        agreedPreStateRoot: hash('parent-state'),
      },
      compression: { data: compressed },
      blob: { blobVersionedHashes: [hash(`blob-${context.l2EndBlock}`)] },
      header: { headerHash: hash(`header-${context.l2EndBlock}`) },
    } as unknown as CandidateBatchV5Artifact;
  }
}

async function main(): Promise<void> {
  await fitThenCapacitySealScenario();
  await singleBlockRejectScenario();
  await maximumBlockAndRestartScenario();
  console.log('Candidate batch sealing tests passed (16 assertions)');
}

async function fitThenCapacitySealScenario(): Promise<void> {
  const repository = new MemorySettlementRepository();
  const origins = new MemoryOriginRepository();
  const builder = new StubBuilder();
  const coordinator = makeCoordinator(repository, origins, builder);
  const first = prepared(1n, 1n, 1n, 3n);
  const firstPreview = preview(1n, hash('block-1'));

  const fit = await coordinator.assessTentativePayload(first, firstPreview);
  assert.equal(fit.canonicalized, false);
  assert.equal(repository.fits.size, 1);
  await coordinator.markCanonical(first, firstPreview.executionPayload);
  assert.equal(repository.fits.get(fitKey(1n, 1n))?.canonicalized, true);
  assert.equal(repository.seals.size, 0);
  origins.included.set(1n, included(first, firstPreview.executionPayload.blockHash));

  builder.capacityViolation = 'TRANSACTION_COUNT';
  const second = prepared(2n, 1n, 1n, 3n);
  await assert.rejects(
    coordinator.assessTentativePayload(second, preview(2n, hash('block-2'))),
    CandidateBatchProductionBlockedError,
  );
  const seal = repository.seals.get('1');
  assert.equal(seal?.l2EndBlock, 1n);
  assert.equal(seal?.reason, 'CAPACITY_TRANSACTION_COUNT');
  await assert.rejects(coordinator.assertProductionMayContinue(1n), CandidateBatchProductionBlockedError);
  await assert.rejects(coordinator.assertProductionMayContinue(2n), CandidateBatchProductionBlockedError);
  assert.equal(repository.fits.has(fitKey(1n, 2n)), false);
}

async function singleBlockRejectScenario(): Promise<void> {
  const repository = new MemorySettlementRepository();
  const origins = new MemoryOriginRepository();
  const builder = new StubBuilder();
  builder.capacityViolation = 'UNCOMPRESSED_BYTES';
  const coordinator = makeCoordinator(repository, origins, builder);
  await assert.rejects(
    coordinator.assessTentativePayload(
      prepared(10n, 2n, 10n, 3n),
      preview(10n, hash('block-10')),
    ),
    CandidateSingleBlockCapacityError,
  );
  assert.equal(repository.fits.size, 0);
  assert.equal(repository.seals.size, 0);
}

async function maximumBlockAndRestartScenario(): Promise<void> {
  const repository = new MemorySettlementRepository();
  const origins = new MemoryOriginRepository();
  const builder = new StubBuilder();
  const coordinator = makeCoordinator(repository, origins, builder);
  const item = prepared(20n, 3n, 20n, 1n);
  const itemPreview = preview(20n, hash('block-20'));
  await coordinator.assessTentativePayload(item, itemPreview);
  origins.included.set(20n, included(item, itemPreview.executionPayload.blockHash));

  await coordinator.reconcileCanonicalHead(20n, itemPreview.executionPayload.blockHash);
  assert.equal(repository.fits.get(fitKey(3n, 20n))?.canonicalized, true);
  assert.equal(repository.seals.get('3')?.reason, 'MAX_BLOCKS');
  await coordinator.reconcileCanonicalHead(20n, itemPreview.executionPayload.blockHash);
  assert.equal(repository.seals.size, 1);
}

function makeCoordinator(
  repository: MemorySettlementRepository,
  origins: MemoryOriginRepository,
  builder: StubBuilder,
): CandidateBatchSealCoordinator {
  return new CandidateBatchSealCoordinator(
    config(),
    { send: async () => { throw new Error('unexpected L1 RPC'); } },
    origins as any,
    repository as any,
    builder,
    async () => ({
      headerHash: hash('parent-header'),
      postStateRoot: hash('parent-state'),
      forcedTransactionsConsumed: 0n,
    }),
  );
}

function prepared(
  blockNumber: bigint,
  batchNumber: bigint,
  batchStart: bigint,
  blocksPerBatch: bigint,
): PreparedL1OriginPayload {
  return {
    l2BlockNumber: blockNumber,
    l1OriginNumber: 100n,
    l1OriginHash: hash('l1-origin'),
    rawTransactions: [],
    transactionHashes: [],
    deposits: [],
    forcedCalls: [],
    noTxPool: false,
    consensusContext: {
      schema: 'teqoin-origin-consensus-context-v1',
      batchNumber: batchNumber.toString(),
      batchStartL2Block: batchStart.toString(),
      configVersion: '4',
      configHash: hash('config'),
      blocksPerBatch: blocksPerBatch.toString(),
      l2BlockGasLimit: '30000000',
      l2BlockTimeSeconds: '5',
      maxSequencerDriftSeconds: '1800',
      maxL1OriginLagBlocks: '160',
      originMaxTransactionsPerBlock: 256,
      originMaxGasPerBlock: '10000000',
      maxForcedCallGas: '5000000',
      batchCodecVersion: '3',
      batchCompressionVersion: '1',
      l1Header: {
        number: '100',
        hash: hash('l1-origin'),
        stateRoot: hash('l1-state'),
        timestamp: '1000',
        gasLimit: '30000000',
        prevRandao: hash('randao'),
        parentBeaconBlockRoot: hash('beacon'),
      },
    },
  };
}

function included(item: PreparedL1OriginPayload, blockHash: string): IncludedOriginBlock {
  return { ...item, l2BlockHash: blockHash };
}

function preview(blockNumber: bigint, blockHash: string): TeQoinPayloadPreview {
  return {
    executionPayload: {
      parentHash: hash(`parent-${blockNumber}`),
      feeRecipient: address(1),
      stateRoot: hash(`state-${blockNumber}`),
      receiptsRoot: hash(`receipts-${blockNumber}`),
      logsBloom: `0x${'00'.repeat(256)}`,
      prevRandao: hash('randao'),
      blockNumber: ethers.toBeHex(blockNumber),
      gasLimit: ethers.toBeHex(30_000_000),
      gasUsed: '0x0',
      timestamp: ethers.toBeHex(1_000n + blockNumber * 5n),
      extraData: '0x',
      baseFeePerGas: '0x1',
      blockHash,
      transactions: [],
      withdrawals: [],
      blobGasUsed: '0x0',
      excessBlobGas: '0x0',
    },
    blockValue: '0x0',
    transactionsRoot: hash(`transactions-${blockNumber}`),
    parentBeaconBlockRoot: hash('beacon'),
    receipts: [],
    messagePasserStorageRoot: hash(`message-passer-${blockNumber}`),
    forcedExecutionResults: [],
  };
}

function config(): Config {
  return {
    l1: { chainId: 11_155_111, rpcUrl: 'http://unused', diamondAddress: address(2) },
    l2: {
      chainId: 42_042,
      rpcUrl: 'http://unused',
      contracts: { bridge: address(3) },
    },
    settlement: {
      mode: 'candidate-v5-blob',
      epochId: 'test-v5',
      activationL2Block: 1n,
      systemConfigAddress: address(4),
      l2MessagePasserAddress: address(5),
      nativeCorePath: '/tmp/unused',
    },
  } as unknown as Config;
}

function fitKey(batch: bigint, end: bigint): string { return `${batch}/${end}`; }
function hash(value: string): string { return ethers.keccak256(ethers.toUtf8Bytes(value)).toLowerCase(); }
function address(value: number): string {
  return ethers.getAddress(`0x${value.toString(16).padStart(40, '0')}`);
}
function sameFit(left: CandidateBatchFitCheckRecord, right: CandidateBatchFitCheckRecord): boolean {
  return left.epochId === right.epochId
    && left.batchNumber === right.batchNumber
    && left.l2StartBlock === right.l2StartBlock
    && left.l2EndBlock === right.l2EndBlock
    && left.blockHash === right.blockHash
    && left.configVersion === right.configVersion
    && left.configHash === right.configHash
    && left.headerHash === right.headerHash
    && left.codecHash === right.codecHash
    && left.compressedHash === right.compressedHash
    && left.codecSize === right.codecSize
    && left.compressedSize === right.compressedSize
    && left.blobCount === right.blobCount;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
