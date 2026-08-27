import assert from 'assert';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ethers } from 'ethers';
import type { Config, BlobTxLifecycleState } from '../types';
import type {
  CandidateBlobLifecycleRecord,
  CandidateLifecycleTransition,
} from '../database/candidate-settlement.repository';
import { CandidateBatchSubmitterService } from '../services/candidate-batch-submitter.service';
import { assertBlobLifecycleTransition } from '../services/candidate-blob-lifecycle';
import { BatchArtifactStore } from '../services/batch-artifact-store.service';

interface Scenario {
  name: string;
  lifecycle: CandidateBlobLifecycleRecord;
  receipt?: any;
  canonicalHash?: string | null;
  head?: number;
  pending?: boolean;
  broadcastError?: Error;
  expectedStates: BlobTxLifecycleState[];
  expectedFailureCode?: string;
  expectedBroadcasts?: number;
  expectedPersisted?: boolean;
}

class MemoryRepository {
  readonly transitions: CandidateLifecycleTransition[] = [];
  constructor(public lifecycle: CandidateBlobLifecycleRecord) {}

  async getUnfinishedLifecycle(): Promise<CandidateBlobLifecycleRecord[]> {
    return [this.lifecycle];
  }

  async transitionLifecycle(input: CandidateLifecycleTransition): Promise<CandidateBlobLifecycleRecord> {
    assertBlobLifecycleTransition(this.lifecycle.state, input.nextState);
    this.transitions.push(input);
    this.lifecycle = {
      ...this.lifecycle,
      state: input.nextState,
      txHash: input.txHash === undefined ? this.lifecycle.txHash : input.txHash,
      l1BlockNumber: input.l1BlockNumber === undefined ? this.lifecycle.l1BlockNumber : input.l1BlockNumber,
      l1BlockHash: input.l1BlockHash === undefined ? this.lifecycle.l1BlockHash : input.l1BlockHash,
      confirmations: input.confirmations ?? this.lifecycle.confirmations,
      failureCode: input.failureCode === undefined ? this.lifecycle.failureCode : input.failureCode,
      failureReason: input.failureReason === undefined ? this.lifecycle.failureReason : input.failureReason,
      updatedAt: new Date(),
    };
    return this.lifecycle;
  }
}

class RecoveryProvider {
  broadcasts = 0;
  constructor(private readonly scenario: Scenario) {}
  async broadcastTransaction(): Promise<any> {
    this.broadcasts += 1;
    if (this.scenario.broadcastError) throw this.scenario.broadcastError;
    return {};
  }
  async getTransactionReceipt(): Promise<any> { return this.scenario.receipt ?? null; }
  async getBlock(): Promise<any> {
    if (this.scenario.canonicalHash === null) return null;
    return { hash: this.scenario.canonicalHash ?? this.scenario.receipt?.blockHash ?? hash('canonical') };
  }
  async getBlockNumber(): Promise<number> { return this.scenario.head ?? 100; }
  async getTransaction(): Promise<any> { return this.scenario.pending === false ? null : {}; }
  async destroy(): Promise<void> {}
}

async function main(): Promise<void> {
  const blockHash = hash('receipt-block');
  const successReceipt = { status: 1, blockNumber: 98, blockHash, hash: hash('tx') };
  const scenarios: Scenario[] = [
    {
      name: 'signed transaction is rebroadcast and marked sent',
      lifecycle: record('SIGNED'),
      expectedStates: ['SENT'],
      expectedBroadcasts: 1,
    },
    {
      name: 'already-known rebroadcast is idempotently marked sent',
      lifecycle: record('SIGNED'),
      broadcastError: new Error('already known'),
      expectedStates: ['SENT'],
      expectedBroadcasts: 1,
    },
    {
      name: 'rebroadcast failure becomes retryable',
      lifecycle: record('SIGNED'),
      broadcastError: new Error('temporary RPC failure'),
      expectedStates: ['FAILED_RETRYABLE'],
      expectedFailureCode: 'REBROADCAST',
      expectedBroadcasts: 1,
    },
    {
      name: 'missing signed bytes fails closed',
      lifecycle: { ...record('SIGNED'), rawSignedTransaction: null },
      expectedStates: ['FAILED_FATAL'],
      expectedFailureCode: 'SIGNED_BYTES_MISSING',
    },
    {
      name: 'sent transaction below confirmation threshold becomes mined',
      lifecycle: record('SENT'),
      receipt: successReceipt,
      head: 98,
      expectedStates: ['MINED'],
    },
    {
      name: 'sent transaction reaches confirmed and persists bundle',
      lifecycle: record('SENT'),
      receipt: successReceipt,
      head: 100,
      expectedStates: ['MINED', 'CONFIRMED'],
      expectedPersisted: true,
    },
    {
      name: 'mined transaction reaches confirmed and persists bundle',
      lifecycle: record('MINED'),
      receipt: successReceipt,
      head: 100,
      expectedStates: ['CONFIRMED'],
      expectedPersisted: true,
    },
    {
      name: 'confirmed transaction is reconciled idempotently',
      lifecycle: record('CONFIRMED'),
      receipt: successReceipt,
      head: 100,
      expectedStates: [],
      expectedPersisted: true,
    },
    {
      name: 'status-zero receipt is fatal',
      lifecycle: record('SENT'),
      receipt: { ...successReceipt, status: 0 },
      expectedStates: ['FAILED_FATAL'],
      expectedFailureCode: 'RECEIPT_STATUS_ZERO',
    },
    {
      name: 'noncanonical receipt is retryable',
      lifecycle: record('SENT'),
      receipt: successReceipt,
      canonicalHash: hash('different-block'),
      expectedStates: ['FAILED_RETRYABLE'],
      expectedFailureCode: 'L1_REORG',
    },
    {
      name: 'disappeared mined receipt is retryable',
      lifecycle: record('MINED'),
      expectedStates: ['FAILED_RETRYABLE'],
      expectedFailureCode: 'L1_REORG',
    },
    {
      name: 'disappeared confirmed receipt is retryable',
      lifecycle: record('CONFIRMED'),
      expectedStates: ['FAILED_RETRYABLE'],
      expectedFailureCode: 'L1_REORG',
    },
    {
      name: 'young pending transaction remains sent',
      lifecycle: { ...record('SENT'), lastBroadcastAt: new Date() },
      pending: true,
      expectedStates: [],
    },
    {
      name: 'dropped transaction becomes retryable',
      lifecycle: { ...record('SENT'), lastBroadcastAt: new Date() },
      pending: false,
      expectedStates: ['FAILED_RETRYABLE'],
      expectedFailureCode: 'DROPPED',
    },
    {
      name: 'stale pending transaction becomes retryable',
      lifecycle: { ...record('SENT'), lastBroadcastAt: new Date(Date.now() - 2_000) },
      pending: true,
      expectedStates: ['FAILED_RETRYABLE'],
      expectedFailureCode: 'PENDING_TIMEOUT',
    },
    {
      name: 'missing sent transaction hash fails closed',
      lifecycle: { ...record('SENT'), txHash: null },
      expectedStates: ['FAILED_FATAL'],
      expectedFailureCode: 'TX_HASH_MISSING',
    },
    {
      name: 'created transaction is resumed by normal submit loop',
      lifecycle: record('CREATED'),
      expectedStates: [],
    },
    {
      name: 'retryable transaction is resumed by normal submit loop',
      lifecycle: record('FAILED_RETRYABLE'),
      expectedStates: [],
    },
  ];

  for (const scenario of scenarios) await runScenario(scenario);
  console.log(JSON.stringify({ ok: true, scenarios: scenarios.length }, null, 2));
}

async function runScenario(scenario: Scenario): Promise<void> {
  const repository = new MemoryRepository(scenario.lifecycle);
  const provider = new RecoveryProvider(scenario);
  const artifactRoot = mkdtempSync(join(tmpdir(), 'teqoin-candidate-recovery-'));
  try {
    const service = new CandidateBatchSubmitterService(config(), {
      l1Provider: provider as any,
      l2Provider: provider as any,
      repository: repository as any,
      originRepository: {} as any,
      artifactStore: new BatchArtifactStore(artifactRoot, false),
      native: nativeStub() as any,
    });
    let persisted = false;
    (service as any).persistConfirmedBundle = async (): Promise<void> => { persisted = true; };
    await (service as any).reconcileLifecycles();

    assert.deepEqual(
      repository.transitions.map((entry) => entry.nextState),
      scenario.expectedStates,
      scenario.name,
    );
    assert.equal(provider.broadcasts, scenario.expectedBroadcasts ?? 0, `${scenario.name}: broadcasts`);
    assert.equal(persisted, scenario.expectedPersisted ?? false, `${scenario.name}: persistence`);
    if (scenario.expectedFailureCode) {
      assert.equal(
        repository.transitions.at(-1)?.failureCode,
        scenario.expectedFailureCode,
        `${scenario.name}: failure code`,
      );
    }
  } finally {
    rmSync(artifactRoot, { recursive: true, force: true });
  }
}

function record(state: BlobTxLifecycleState): CandidateBlobLifecycleRecord {
  const now = new Date();
  const failure = state === 'FAILED_RETRYABLE' || state === 'FAILED_FATAL';
  return {
    epochId: 'testnet-v5',
    batchNumber: 1n,
    state,
    signerAddress: address(1),
    nonce: 7n,
    txHash: ['SENT', 'MINED', 'CONFIRMED', 'VERIFIED'].includes(state) ? hash('tx') : hash('signed-tx'),
    replacementTxHash: null,
    rawSignedTransaction: state === 'SIGNED' ? '0x03' : null,
    transactionRequest: null,
    blobVersionedHashes: [`0x01${'11'.repeat(31)}`],
    daCommitment: hash('da'),
    daDataHash: hash('data'),
    daByteSize: 32,
    headerHash: hash('header'),
    attempts: 1,
    failureCode: failure ? 'PREVIOUS' : null,
    failureReason: failure ? 'previous retryable failure' : null,
    l1BlockNumber: ['MINED', 'CONFIRMED', 'VERIFIED'].includes(state) ? 98n : null,
    l1BlockHash: ['MINED', 'CONFIRMED', 'VERIFIED'].includes(state) ? hash('receipt-block') : null,
    confirmations: state === 'CONFIRMED' || state === 'VERIFIED' ? 3 : 0,
    verification: state === 'VERIFIED' ? { evidenceHash: hash('evidence') } : null,
    firstSentAt: ['SENT', 'MINED', 'CONFIRMED', 'VERIFIED'].includes(state) ? now : null,
    lastBroadcastAt: ['SENT', 'MINED', 'CONFIRMED', 'VERIFIED'].includes(state) ? now : null,
    verifiedAt: state === 'VERIFIED' ? now : null,
    createdAt: now,
    updatedAt: now,
  };
}

function config(): Config {
  return {
    l1: { rpcUrl: 'http://127.0.0.1:1', wsUrl: 'ws://127.0.0.1:1', chainId: 11155111, diamondAddress: address(2) },
    l2: {
      rpcUrl: 'http://127.0.0.1:2', wsUrl: 'ws://127.0.0.1:2', chainId: 420377,
      engineUrl: 'http://127.0.0.1:3', jwtSecretPath: '/tmp/unused',
      contracts: { teqToken: address(3), bridge: address(4), staking: address(5) },
    },
    sequencer: { address: address(6), privateKey: `0x${'11'.repeat(32)}`, withdrawalQuarantineSenders: [] },
    batch: { size: 100, interval: 500, gasLimit: 3_000_000 },
    database: { url: 'postgres://unused' },
    logging: { level: 'error', file: '/tmp/unused.log' },
    healthCheck: { port: 3000 }, retry: { attempts: 3, delay: 1 },
    maxConcurrentDeposits: 1, depositBacklogSlots: 0,
    l1Origin: {
      mode: 'engine', activationL2Block: 1000n, scanStartL1Block: 1n,
      anchorL1BlockHash: hash('anchor'), settlementAddress: address(2), l2BridgeAddress: address(4),
      forcedQueueStart: 0n, maxScanBlocks: 128, maxBlockGasLimit: 10_000_000n,
      maxTransactionsPerBlock: 256, pollIntervalMs: 1000, nativeCorePath: '/tmp/unused', traceRpcUrl: 'http://127.0.0.1:2',
    },
    settlement: {
      mode: 'candidate-v5-blob', epochId: 'testnet-v5', activationL2Block: 1000n,
      systemConfigAddress: address(7), l2MessagePasserAddress: address(8), nativeCorePath: '/tmp/unused',
      confirmations: 3, pollIntervalMs: 1, receiptTimeoutMs: 1, pendingTimeoutMs: 1000,
      gasSafetyBps: 12_500, maxAttempts: 5,
    },
  };
}

function nativeStub(): Record<string, (...args: any[]) => any> {
  return {
    assessFaultProofBatchV3CapacityJson: () => ({
      fits: true,
      blockCount: 1,
      transactionCount: 0,
      depositCount: 0,
      forcedCallCount: 0,
      withdrawalCount: 0,
      uncompressedSize: 1,
    }),
    encodeFaultProofBatchV3Json: () => Buffer.alloc(1),
    validateFaultProofBatchV3: () => undefined,
    decodeFaultProofBatchV3Summary: () => '{}',
    compressZstd: () => ({ data: Buffer.alloc(1), algorithm: 'zstd', rawSize: 1, compressedSize: 1, ratio: 1 }),
    buildExecutionTraceV1: () => ({ root: hash('trace'), traceLength: 1 }),
    buildBatchHeaderV5BlobJson: () => '{}',
    decodeBatchHeaderV5BlobCalldata: () => '{}',
  };
}

function hash(value: string): string { return ethers.keccak256(ethers.toUtf8Bytes(value)); }
function address(value: number): string { return ethers.getAddress(`0x${value.toString(16).padStart(40, '0')}`); }

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
