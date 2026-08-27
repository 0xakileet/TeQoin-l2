import { ethers } from 'ethers';
import { Config } from '../types';
import {
  DerivedL1OriginsJson,
  ForcedExecutionResultJson,
  IncludedOriginBlock,
  L1OriginRepository,
  L1SourcePositionJson,
  OriginConsensusContextJson,
  OriginSelectionLimits,
  PreparedOriginBlock,
} from '../database/l1-origin.repository';
import { logger, logService } from '../utils/logger';
import { ExecutionPayloadV2 } from '../engine/engine-api-client';
import { HardforkCheckpoint, loadAndVerifyCheckpoint } from './testnet-hardfork-checkpoint';
import { activationParentL2Block, firstRuleL2Block } from './testnet-hardfork-activation';
import {
  AuthenticatedSystemConfigV4,
  NativeSystemConfigV4Proof,
  SystemConfigProofService,
} from './system-config-proof.service';
import { HeliosFinalityService } from './l1-finality.service';

const SETTLEMENT_EVENTS = new ethers.Interface([
  'event DepositEnqueued(bytes32 indexed depositId,uint256 indexed nonce,address indexed from,address to,address l1Token,address l2Token,uint256 amount,uint16 formatVersion)',
  'event ForcedCallEnqueued(uint256 indexed queueIndex,bytes32 indexed queueId,address indexed enqueuer,address target,uint64 gasLimit,uint64 enqueuedAt,uint64 inclusionDeadline,uint16 formatVersion,bytes data)',
]);
const DEPOSIT_TOPIC = SETTLEMENT_EVENTS.getEvent('DepositEnqueued')!.topicHash.toLowerCase();
const FORCED_TOPIC = SETTLEMENT_EVENTS.getEvent('ForcedCallEnqueued')!.topicHash.toLowerCase();
const SETTLEMENT_STATE = new ethers.Interface([
  'function latestBatchState() view returns (uint256 latestBatch,uint256 latestL2Block,uint256 latestFinalized,uint256 firstInvalid)',
]);

interface NativeL1OriginDerivationV1 extends NativeSystemConfigV4Proof {
  deriveL1OriginTransactionsV1Json(input: string): string;
}

interface RawRpcBlock {
  number: string;
  hash: string;
  parentHash: string;
}

interface RawRpcLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  blockHash: string;
  transactionIndex: string;
  transactionHash: string;
  logIndex: string;
  removed?: boolean;
}

interface RawRpcReceipt {
  status: string;
  blockNumber: string;
  blockHash: string;
  transactionIndex: string;
  transactionHash: string;
  gasUsed: string;
  logs: RawRpcLog[];
}

interface CallTrace {
  output?: string;
  error?: string;
}

export interface PreparedL1OriginPayload extends PreparedOriginBlock {}

export function isOriginBatchStart(
  blockNumber: bigint,
  activationBlock: bigint,
  batchSize: bigint,
): boolean {
  const first = firstRuleL2Block(activationBlock);
  if (batchSize <= 0n || blockNumber < first) return false;
  return (blockNumber - first) % batchSize === 0n;
}

export function assertOriginPayloadPrefix(
  prepared: PreparedOriginBlock,
  payload: Pick<ExecutionPayloadV2, 'blockNumber' | 'transactions'>,
): void {
  if (BigInt(payload.blockNumber) !== prepared.l2BlockNumber) {
    throw new Error(
      `Engine payload block mismatch expected=${prepared.l2BlockNumber} actual=${BigInt(payload.blockNumber)}`,
    );
  }
  if (payload.transactions.length < prepared.rawTransactions.length) {
    throw new Error('Engine payload omitted prepared L1-origin transactions');
  }
  for (let index = 0; index < prepared.rawTransactions.length; index += 1) {
    const expectedRaw = prepared.rawTransactions[index].toLowerCase();
    const actualRaw = payload.transactions[index]?.toLowerCase();
    if (actualRaw !== expectedRaw) {
      throw new Error(`Engine payload L1-origin prefix mismatch at transaction ${index}`);
    }
    const actualHash = ethers.keccak256(actualRaw);
    if (actualHash.toLowerCase() !== prepared.transactionHashes[index]) {
      throw new Error(`Engine payload L1-origin hash mismatch at transaction ${index}`);
    }
  }
}

/**
 * Finalized-L1 derivation coordinator for the post-fork type-0x7e path.
 *
 * `shadow` only scans and persists canonical candidates. `engine` additionally
 * prepares an authenticated Engine API prefix and owns commit/recovery. The
 * legacy EOA listener/processor remains selected only by the manager in
 * `legacy-eoa` and `shadow` modes.
 */
export class L1OriginDerivationService {
  private readonly repository = new L1OriginRepository();
  private readonly native: NativeL1OriginDerivationV1 | null;
  private l1Provider: ethers.JsonRpcProvider | null = null;
  private traceProvider: ethers.JsonRpcProvider | null = null;
  private heliosProvider: ethers.JsonRpcProvider | null = null;
  private finalityService: HeliosFinalityService | null = null;
  private systemConfigProof: SystemConfigProofService | null = null;
  private checkpoint: HardforkCheckpoint | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private scanInFlight: Promise<void> | null = null;
  private running = false;

  constructor(private readonly config: Config) {
    if (config.l1Origin.mode === 'legacy-eoa') {
      this.native = null;
      return;
    }
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    this.native = require(config.l1Origin.nativeCorePath) as NativeL1OriginDerivationV1;
    if (typeof this.native?.deriveL1OriginTransactionsV1Json !== 'function') {
      throw new Error('Native TeQoin core does not export L1-origin V1 derivation');
    }
  }

  async start(currentL2Head: bigint): Promise<void> {
    if (this.config.l1Origin.mode === 'legacy-eoa') return;
    if (
      this.config.settlement.mode === 'candidate-v5-blob'
      && this.config.l1Origin.finalityMode !== 'helios'
    ) {
      throw new Error('Candidate Blob origin derivation requires authenticated Helios finality');
    }
    this.assertPinnedHardforkOrigin();
    logService('L1-ORIGIN', `Starting ${this.config.l1Origin.mode} mode`);
    this.l1Provider = new ethers.JsonRpcProvider(this.config.l1.rpcUrl);
    this.traceProvider = new ethers.JsonRpcProvider(this.config.l1Origin.traceRpcUrl);
    const [l1Network, l2Network] = await Promise.all([
      this.l1Provider.getNetwork(),
      this.traceProvider.getNetwork(),
    ]);
    if (l1Network.chainId !== BigInt(this.config.l1.chainId)) {
      throw new Error(`L1-origin provider chain mismatch: ${l1Network.chainId}`);
    }
    if (l2Network.chainId !== BigInt(this.config.l2.chainId)) {
      throw new Error(`L1-origin trace provider chain mismatch: ${l2Network.chainId}`);
    }
    if (this.config.l1Origin.finalityMode === 'helios') {
      if (!this.config.l1Origin.heliosRpcUrl) {
        throw new Error('Helios finality mode requires L1_HELIOS_RPC_URL');
      }
      this.heliosProvider = new ethers.JsonRpcProvider(this.config.l1Origin.heliosRpcUrl);
      this.finalityService = new HeliosFinalityService(
        this.heliosProvider,
        this.l1Provider,
        BigInt(this.config.l1.chainId),
        this.config.l1Origin.finalityMaxAgeSeconds ?? 1_800,
      );
      await this.finalityService.initialize();
    }
    if (this.config.settlement.mode !== 'legacy') {
      this.systemConfigProof = new SystemConfigProofService(
        this.l1Provider,
        this.native!,
        {
          l1ChainId: BigInt(this.config.l1.chainId),
          l2ChainId: BigInt(this.config.l2.chainId),
          systemConfig: this.config.settlement.systemConfigAddress!,
          settlementContract: this.config.l1.diamondAddress,
        },
      );
    }

    const anchorNumber = this.config.l1Origin.scanStartL1Block - 1n;
    const anchor = await this.fetchRawBlock(anchorNumber);
    if (anchor.hash.toLowerCase() !== this.config.l1Origin.anchorL1BlockHash.toLowerCase()) {
      throw new Error('Configured L1-origin anchor hash is not canonical at scanStart-1');
    }
    await this.repository.initializeState({
      activationL1Block: this.config.l1Origin.scanStartL1Block,
      activationL1ParentHash: anchor.hash,
      forcedQueueStart: this.config.l1Origin.forcedQueueStart,
    });

    if (this.config.l1Origin.mode === 'engine') {
      const activationParent = activationParentL2Block(this.config.l1Origin.activationL2Block);
      if (currentL2Head < activationParent) {
        throw new Error(
          `Engine origin mode must not start early; head=${currentL2Head} activationParent=${activationParent}`,
        );
      }
      if (currentL2Head > activationParent) {
        const persisted = await this.repository.getIncludedBlock(currentL2Head);
        if (!persisted) {
          throw new Error(`Post-fork L2 head ${currentL2Head} has no durable origin metadata`);
        }
      }
      await this.reconcilePreparedBlocks(currentL2Head);
    }

    this.running = true;
    await this.scanFinalizedL1();
    this.pollTimer = setInterval(() => {
      this.scanFinalizedL1().catch((error) => {
        logger.error('Finalized L1-origin scan failed', { error: errorMessage(error) });
      });
    }, this.config.l1Origin.pollIntervalMs);
    logService('L1-ORIGIN', 'Started successfully', {
      mode: this.config.l1Origin.mode,
      activationL2Block: this.config.l1Origin.activationL2Block.toString(),
      firstRuleL2Block: firstRuleL2Block(this.config.l1Origin.activationL2Block).toString(),
      scanStartL1Block: this.config.l1Origin.scanStartL1Block.toString(),
      limitsSource: this.systemConfigProof ? 'authenticated-system-config-v4' : 'legacy-environment',
      finalitySource: this.finalityService ? 'helios-light-client' : 'execution-rpc-label',
    });
  }

  private assertPinnedHardforkOrigin(): void {
    if (this.config.settlement.mode === 'legacy') return;
    const path = this.config.settlement.checkpointManifestPath;
    const pin = this.config.settlement.checkpointManifestHash;
    if (!path || !pin) {
      if (this.config.settlement.mode === 'candidate-v5-blob') {
        throw new Error('Candidate Blob origin derivation requires a pinned hard-fork checkpoint');
      }
      return;
    }
    const checkpoint = loadAndVerifyCheckpoint(path, pin);
    this.checkpoint = checkpoint;
    if (checkpoint.epochId !== this.config.settlement.epochId) {
      throw new Error('L1-origin checkpoint epoch mismatch');
    }
    if (BigInt(checkpoint.l1Origin.scanStartL1Block) !== this.config.l1Origin.scanStartL1Block) {
      throw new Error('L1-origin checkpoint scan start mismatch');
    }
    if (checkpoint.l1Origin.scanStartL1ParentHash.toLowerCase() !== this.config.l1Origin.anchorL1BlockHash.toLowerCase()) {
      throw new Error('L1-origin checkpoint parent hash mismatch');
    }
    if (BigInt(checkpoint.l1Origin.forcedQueueStart) !== this.config.l1Origin.forcedQueueStart) {
      throw new Error('L1-origin checkpoint forced-queue start mismatch');
    }
    if (checkpoint.l1Origin.previousDepositSource !== null) {
      throw new Error('Fresh candidate settlement cannot inherit a legacy deposit cursor');
    }
    if (checkpoint.postFork.settlementContract.toLowerCase() !== this.config.l1Origin.settlementAddress.toLowerCase()) {
      throw new Error('L1-origin checkpoint settlement mismatch');
    }
    if (checkpoint.postFork.l2Bridge.toLowerCase() !== this.config.l1Origin.l2BridgeAddress.toLowerCase()) {
      throw new Error('L1-origin checkpoint L2 bridge mismatch');
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.scanInFlight) await this.scanInFlight;
    await Promise.all([
      this.l1Provider?.destroy(),
      this.traceProvider?.destroy(),
      this.heliosProvider?.destroy(),
    ]);
    this.l1Provider = null;
    this.traceProvider = null;
    this.heliosProvider = null;
    this.finalityService = null;
    this.systemConfigProof = null;
  }

  isActive(): boolean {
    return this.config.l1Origin.mode === 'legacy-eoa' || this.running;
  }

  async preparePayload(nextL2Block: bigint): Promise<PreparedL1OriginPayload | null> {
    if (this.config.l1Origin.mode !== 'engine') return null;
    if (!this.running) throw new Error('L1-origin service is not running');
    if (nextL2Block < firstRuleL2Block(this.config.l1Origin.activationL2Block)) {
      throw new Error('Engine origin mode cannot build a pre-activation block');
    }
    await this.scanFinalizedL1();
    if (!this.systemConfigProof || !this.l1Provider) {
      throw new Error('Engine origin mode requires authenticated SystemConfig V4 proofs');
    }
    const originState = await this.repository.getState();
    const schedule = await this.readBatchScheduleAt(originState.lastScannedL1Block);
    if (schedule.firstInvalid !== 0n) {
      throw new Error(`Candidate settlement is invalid from batch ${schedule.firstInvalid}`);
    }
    const batchNumber = schedule.latestBatch + 1n;
    const batchStart = schedule.latestL2Block + 1n;
    if (nextL2Block < batchStart) {
      throw new Error(
        `Local L2 head is behind authenticated settlement state: next=${nextL2Block} start=${batchStart}`,
      );
    }
    const authenticated = await this.systemConfigProof.authenticate({
      batchNumber,
      l1OriginNumber: originState.lastScannedL1Block,
      l1OriginHash: originState.lastScannedL1BlockHash,
    });
    this.assertCheckpointConfigAnchor(batchNumber, authenticated);
    const maximumBlocks = authenticated.derivationConfig.blocksPerBatch;
    const batchEnd = batchStart + maximumBlocks - 1n;
    if (nextL2Block > batchEnd) {
      throw new Error(
        `Batch ${batchNumber} reached authenticated ${maximumBlocks}-block ceiling; settlement must advance before block ${nextL2Block}`,
      );
    }
    const firstBlock = await this.repository.getIncludedBlock(batchStart);
    if (firstBlock) assertSameBatchConfig(firstBlock.consensusContext, authenticated, batchNumber, batchStart);

    const latest = await this.l1Provider.send('eth_getBlockByNumber', ['latest', false]) as RawRpcBlock | null;
    if (!latest?.number) throw new Error('L1 RPC returned no latest block while checking origin lag');
    const latestNumber = parseQuantity(latest.number, 'latest.number');
    if (originState.lastScannedL1Block >= latestNumber) {
      throw new Error('Selected L1 origin is not historical relative to the current L1 head');
    }
    if (latestNumber - originState.lastScannedL1Block > authenticated.engineConfig.maxL1OriginLagBlocks) {
      throw new Error('Selected finalized L1 origin exceeds the authenticated maximum lag');
    }

    const limits: OriginSelectionLimits = {
      maxTransactions: authenticated.derivationConfig.originMaxTransactionsPerBlock,
      maxGas: authenticated.derivationConfig.originMaxGasPerBlock,
      allowForced: nextL2Block === batchStart,
    };
    const consensusContext = toConsensusContext(authenticated, batchStart);
    return this.repository.prepareBlock(nextL2Block, limits, consensusContext);
  }

  /**
   * Re-prove the current post-fork head after every service/Geth restart. This
   * deliberately does not trust the persisted consensus_context JSON: Rust
   * authenticates the historical SystemConfig snapshot and L1 header again,
   * then every persisted field must match before Geth can authorize the head.
   */
  async reauthenticateIncludedPayload(
    l2BlockNumber: bigint,
    expectedL2BlockHash: string,
  ): Promise<IncludedOriginBlock> {
    if (this.config.l1Origin.mode !== 'engine' || !this.systemConfigProof) {
      throw new Error('L1-origin payload reauthentication requires active Engine mode');
    }
    const persisted = await this.repository.getIncludedBlock(l2BlockNumber);
    if (!persisted) {
      throw new Error(`Post-fork L2 block ${l2BlockNumber} has no included origin metadata`);
    }
    if (persisted.l2BlockHash.toLowerCase() !== requireHash(expectedL2BlockHash, 'L2 block hash')) {
      throw new Error(`Persisted L1-origin metadata does not match L2 block ${l2BlockNumber}`);
    }
    this.systemConfigProof.clearCache();
    const authenticated = await this.systemConfigProof.authenticate({
      batchNumber: BigInt(persisted.consensusContext.batchNumber),
      l1OriginNumber: persisted.l1OriginNumber,
      l1OriginHash: persisted.l1OriginHash,
    });
    const reproved = toConsensusContext(
      authenticated,
      BigInt(persisted.consensusContext.batchStartL2Block),
    );
    assertSameConsensusContext(persisted.consensusContext, reproved, l2BlockNumber);
    if (persisted.noTxPool) {
      throw new Error(`Canonical post-fork L2 block ${l2BlockNumber} persisted noTxPool=true`);
    }
    return persisted;
  }

  private async readBatchScheduleAt(blockNumber: bigint): Promise<{
    latestBatch: bigint;
    latestL2Block: bigint;
    firstInvalid: bigint;
  }> {
    const data = SETTLEMENT_STATE.encodeFunctionData('latestBatchState');
    const raw = await this.l1Provider!.send('eth_call', [
      { to: this.config.l1.diamondAddress, data },
      toQuantity(blockNumber),
    ]);
    if (typeof raw !== 'string') throw new Error('Settlement latestBatchState returned non-hex data');
    const decoded = SETTLEMENT_STATE.decodeFunctionResult('latestBatchState', raw);
    return {
      latestBatch: BigInt(decoded[0]),
      latestL2Block: BigInt(decoded[1]),
      firstInvalid: BigInt(decoded[3]),
    };
  }

  private assertCheckpointConfigAnchor(
    batchNumber: bigint,
    authenticated: AuthenticatedSystemConfigV4,
  ): void {
    if (!this.checkpoint || batchNumber !== 1n) return;
    if (
      authenticated.engineConfig.configVersion !== BigInt(this.checkpoint.postFork.systemConfigVersion)
      || authenticated.engineConfig.configHash !== this.checkpoint.postFork.systemConfigHash.toLowerCase()
    ) {
      throw new Error('Authenticated first-batch SystemConfig does not match the signed checkpoint');
    }
  }

  async abortPayload(prepared: PreparedL1OriginPayload | null): Promise<void> {
    if (prepared) await this.repository.abortPreparedBlock(prepared.l2BlockNumber);
  }

  async commitPayload(
    prepared: PreparedL1OriginPayload | null,
    payload: ExecutionPayloadV2,
  ): Promise<IncludedOriginBlock | null> {
    if (!prepared) return null;
    assertOriginPayloadPrefix(prepared, payload);
    const forcedResults = await this.collectForcedResults(prepared);
    return this.repository.commitPreparedBlock({
      l2BlockNumber: prepared.l2BlockNumber,
      l2BlockHash: payload.blockHash,
      forcedResults,
    });
  }

  async scanFinalizedL1(): Promise<void> {
    if (!this.l1Provider) throw new Error('L1-origin provider is not initialized');
    if (this.scanInFlight) return this.scanInFlight;
    this.scanInFlight = this.scanFinalizedL1Inner();
    try {
      await this.scanInFlight;
    } finally {
      this.scanInFlight = null;
    }
  }

  private async scanFinalizedL1Inner(): Promise<void> {
    const state = await this.repository.getState();
    const cursorBlock = await this.fetchRawBlock(state.lastScannedL1Block);
    if (cursorBlock.hash.toLowerCase() !== state.lastScannedL1BlockHash) {
      throw new Error('Persisted finalized L1-origin cursor is no longer canonical');
    }
    const finalized = this.finalityService
      ? await this.finalityService.getFinalizedBlock()
      : await this.l1Provider!.send('eth_getBlockByNumber', ['finalized', false]) as RawRpcBlock | null;
    if (!finalized?.number || !finalized.hash) {
      throw new Error('L1 RPC does not expose an explicit finalized block');
    }
    const finalizedNumber = parseQuantity(finalized.number, 'finalized.number');
    if (finalizedNumber <= state.lastScannedL1Block) return;

    const from = state.lastScannedL1Block + 1n;
    const to = minBigInt(
      finalizedNumber,
      state.lastScannedL1Block + BigInt(this.config.l1Origin.maxScanBlocks),
    );
    const canonicalBlocks: Array<{ number: string; hash: string }> = [];
    let expectedParent = state.lastScannedL1BlockHash;
    for (let number = from; number <= to; number += 1n) {
      const block = await this.fetchRawBlock(number);
      if (block.parentHash.toLowerCase() !== expectedParent) {
        throw new Error(`Finalized L1 block parent mismatch at ${number}`);
      }
      canonicalBlocks.push({ number: number.toString(), hash: block.hash.toLowerCase() });
      expectedParent = block.hash.toLowerCase();
    }

    const logs = await this.l1Provider!.send('eth_getLogs', [{
      address: this.config.l1Origin.settlementAddress,
      fromBlock: toQuantity(from),
      toBlock: toQuantity(to),
      topics: [[DEPOSIT_TOPIC, FORCED_TOPIC]],
    }]) as RawRpcLog[];
    logs.sort(compareLogs);
    const receipts = new Map<string, RawRpcReceipt>();
    const events = [];
    for (const log of logs) {
      validateLogShape(log, from, to, this.config.l1Origin.settlementAddress);
      const txHash = log.transactionHash.toLowerCase();
      let receipt = receipts.get(txHash);
      if (!receipt) {
        const fetched = await this.l1Provider!.send(
          'eth_getTransactionReceipt',
          [txHash],
        ) as RawRpcReceipt | null;
        if (!fetched) throw new Error(`Missing finalized L1 receipt ${txHash}`);
        receipt = fetched;
        receipts.set(txHash, receipt);
      }
      assertReceiptContainsLog(receipt, log);
      events.push({
        source: sourceFromLog(log),
        address: log.address.toLowerCase(),
        topics: log.topics.map((topic) => topic.toLowerCase()),
        data: log.data.toLowerCase(),
        receiptSuccess: parseQuantity(receipt.status, 'receipt.status') === 1n,
      });
    }

    const input = {
      l1ChainId: String(this.config.l1.chainId),
      l2ChainId: String(this.config.l2.chainId),
      settlementContract: this.config.l1Origin.settlementAddress,
      l2Bridge: this.config.l1Origin.l2BridgeAddress,
      canonicalBlocks,
      previousDepositSource: state.lastDepositSource,
      forcedQueueStart: state.discoveredForcedTail.toString(),
      events,
    };
    const derived = JSON.parse(
      this.native!.deriveL1OriginTransactionsV1Json(JSON.stringify(input)),
    ) as DerivedL1OriginsJson;
    if (
      BigInt(derived.l1OriginNumber) !== to
      || derived.l1OriginHash.toLowerCase() !== expectedParent
    ) {
      throw new Error('Rust L1-origin derivation returned the wrong finalized endpoint');
    }
    await this.repository.persistScan(state, derived);
    logService('L1-ORIGIN', 'Finalized range persisted', {
      from: from.toString(),
      to: to.toString(),
      deposits: derived.deposits.length,
      forcedCalls: derived.forcedCalls.length,
    });
  }

  private async collectForcedResults(
    prepared: PreparedOriginBlock,
  ): Promise<Map<string, ForcedExecutionResultJson>> {
    if (!this.traceProvider) throw new Error('L1-origin trace provider is not initialized');
    const results = new Map<string, ForcedExecutionResultJson>();
    const firstForced = prepared.deposits.length;
    for (let index = 0; index < prepared.forcedCalls.length; index += 1) {
      const transactionHash = prepared.transactionHashes[firstForced + index];
      const receipt = await this.traceProvider.send('eth_getTransactionReceipt', [transactionHash]) as RawRpcReceipt | null;
      if (!receipt || BigInt(receipt.blockNumber) !== prepared.l2BlockNumber) {
        throw new Error(`Missing canonical forced-call receipt ${transactionHash}`);
      }
      const trace = await this.traceProvider.send('debug_traceTransaction', [
        transactionHash,
        { tracer: 'callTracer', tracerConfig: { onlyTopCall: true }, timeout: '10s' },
      ]) as CallTrace;
      const success = parseQuantity(receipt.status, 'forced receipt.status') === 1n;
      if (success === Boolean(trace.error)) {
        throw new Error(`Forced receipt/trace status mismatch for ${transactionHash}`);
      }
      const output = normalizeHexBytes(trace.output || '0x');
      results.set(transactionHash.toLowerCase(), {
        success,
        gasUsed: parseQuantity(receipt.gasUsed, 'forced receipt.gasUsed').toString(),
        returnDataHash: ethers.keccak256(output),
      });
    }
    return results;
  }

  private async reconcilePreparedBlocks(currentL2Head: bigint): Promise<void> {
    const preparedBlocks = await this.repository.listPreparedBlocks();
    for (const prepared of preparedBlocks) {
      if (prepared.l2BlockNumber > currentL2Head) continue;
      const block = await this.traceProvider!.send('eth_getBlockByNumber', [
        toQuantity(prepared.l2BlockNumber),
        false,
      ]) as { hash: string; number: string; transactions: string[] } | null;
      if (!block) throw new Error(`Missing canonical L2 block ${prepared.l2BlockNumber} during recovery`);
      const hashes = block.transactions.map((hash) => hash.toLowerCase());
      const matches = prepared.transactionHashes.every((hash, index) => hashes[index] === hash);
      if (!matches) {
        logger.error('Prepared origin prefix was not included in canonical L2 block; requeueing', {
          l2BlockNumber: prepared.l2BlockNumber.toString(),
        });
        await this.repository.abortPreparedBlock(prepared.l2BlockNumber);
        continue;
      }
      const payload = {
        blockNumber: block.number,
        blockHash: block.hash,
        transactions: prepared.rawTransactions,
      } as ExecutionPayloadV2;
      await this.commitPayload(prepared, payload);
    }
  }

  private async fetchRawBlock(blockNumber: bigint): Promise<RawRpcBlock> {
    const block = await this.l1Provider!.send('eth_getBlockByNumber', [toQuantity(blockNumber), false]) as RawRpcBlock | null;
    if (!block || parseQuantity(block.number, 'block.number') !== blockNumber) {
      throw new Error(`Missing canonical L1 block ${blockNumber}`);
    }
    requireHash(block.hash, 'block.hash');
    requireHash(block.parentHash, 'block.parentHash');
    return block;
  }
}

function compareLogs(left: RawRpcLog, right: RawRpcLog): number {
  const fields: Array<[bigint, bigint]> = [
    [BigInt(left.blockNumber), BigInt(right.blockNumber)],
    [BigInt(left.transactionIndex), BigInt(right.transactionIndex)],
    [BigInt(left.logIndex), BigInt(right.logIndex)],
  ];
  for (const [a, b] of fields) {
    if (a < b) return -1;
    if (a > b) return 1;
  }
  return 0;
}

function validateLogShape(log: RawRpcLog, from: bigint, to: bigint, settlement: string): void {
  const blockNumber = parseQuantity(log.blockNumber, 'log.blockNumber');
  if (
    log.removed
    || blockNumber < from
    || blockNumber > to
    || log.address.toLowerCase() !== settlement.toLowerCase()
    || ![DEPOSIT_TOPIC, FORCED_TOPIC].includes(log.topics[0]?.toLowerCase())
  ) {
    throw new Error('L1 RPC returned a non-canonical settlement log');
  }
  requireHash(log.blockHash, 'log.blockHash');
  requireHash(log.transactionHash, 'log.transactionHash');
}

function assertReceiptContainsLog(receipt: RawRpcReceipt, expected: RawRpcLog): void {
  if (
    receipt.blockHash.toLowerCase() !== expected.blockHash.toLowerCase()
    || receipt.transactionHash.toLowerCase() !== expected.transactionHash.toLowerCase()
    || BigInt(receipt.blockNumber) !== BigInt(expected.blockNumber)
    || BigInt(receipt.transactionIndex) !== BigInt(expected.transactionIndex)
  ) {
    throw new Error('Settlement receipt identity does not match log source');
  }
  const match = receipt.logs.find((log) => BigInt(log.logIndex) === BigInt(expected.logIndex));
  if (
    !match
    || match.address.toLowerCase() !== expected.address.toLowerCase()
    || match.data.toLowerCase() !== expected.data.toLowerCase()
    || JSON.stringify(match.topics.map((topic) => topic.toLowerCase()))
      !== JSON.stringify(expected.topics.map((topic) => topic.toLowerCase()))
  ) {
    throw new Error('Settlement log is not authenticated by its transaction receipt');
  }
}

function sourceFromLog(log: RawRpcLog): L1SourcePositionJson {
  return {
    blockNumber: BigInt(log.blockNumber).toString(),
    transactionIndex: BigInt(log.transactionIndex).toString(),
    logIndex: BigInt(log.logIndex).toString(),
    blockHash: log.blockHash.toLowerCase(),
    transactionHash: log.transactionHash.toLowerCase(),
  };
}

function parseQuantity(value: string, name: string): bigint {
  try {
    if (!/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value)) throw new Error('non-canonical quantity');
    return BigInt(value);
  } catch (error) {
    throw new Error(`Invalid ${name}: ${errorMessage(error)}`);
  }
}

function toQuantity(value: bigint): string {
  if (value < 0n) throw new Error('Negative JSON-RPC quantity');
  return `0x${value.toString(16)}`;
}

function requireHash(value: string, name: string): string {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) throw new Error(`Invalid ${name}`);
  return value.toLowerCase();
}

function normalizeHexBytes(value: string): string {
  if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(value)) throw new Error('Invalid trace return data');
  return value.toLowerCase();
}

function minBigInt(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default L1OriginDerivationService;

function toConsensusContext(
  authenticated: AuthenticatedSystemConfigV4,
  batchStartL2Block: bigint,
): OriginConsensusContextJson {
  const { l1Header, engineConfig, derivationConfig } = authenticated;
  return {
    schema: 'teqoin-origin-consensus-context-v1',
    batchNumber: engineConfig.batchNumber.toString(),
    batchStartL2Block: batchStartL2Block.toString(),
    configVersion: engineConfig.configVersion.toString(),
    configHash: engineConfig.configHash,
    blocksPerBatch: derivationConfig.blocksPerBatch.toString(),
    l2BlockGasLimit: engineConfig.l2BlockGasLimit.toString(),
    l2BlockTimeSeconds: engineConfig.l2BlockTimeSeconds.toString(),
    maxSequencerDriftSeconds: engineConfig.maxSequencerDriftSeconds.toString(),
    maxL1OriginLagBlocks: engineConfig.maxL1OriginLagBlocks.toString(),
    originMaxTransactionsPerBlock: derivationConfig.originMaxTransactionsPerBlock,
    originMaxGasPerBlock: derivationConfig.originMaxGasPerBlock.toString(),
    maxForcedCallGas: derivationConfig.maxForcedCallGas.toString(),
    batchCodecVersion: derivationConfig.batchCodecVersion.toString(),
    batchCompressionVersion: derivationConfig.batchCompressionVersion.toString(),
    l1Header: {
      number: l1Header.number.toString(),
      hash: l1Header.hash,
      stateRoot: l1Header.stateRoot,
      timestamp: l1Header.timestamp.toString(),
      gasLimit: l1Header.gasLimit.toString(),
      prevRandao: l1Header.prevRandao,
      parentBeaconBlockRoot: l1Header.parentBeaconBlockRoot,
    },
  };
}

function assertSameBatchConfig(
  persisted: OriginConsensusContextJson,
  authenticated: AuthenticatedSystemConfigV4,
  batchNumber: bigint,
  batchStartL2Block: bigint,
): void {
  if (
    BigInt(persisted.batchNumber) !== batchNumber
    || BigInt(persisted.batchStartL2Block) !== batchStartL2Block
    || BigInt(persisted.configVersion) !== authenticated.engineConfig.configVersion
    || persisted.configHash.toLowerCase() !== authenticated.engineConfig.configHash
    || BigInt(persisted.blocksPerBatch) !== authenticated.derivationConfig.blocksPerBatch
    || BigInt(persisted.l2BlockGasLimit) !== authenticated.engineConfig.l2BlockGasLimit
    || BigInt(persisted.l2BlockTimeSeconds) !== authenticated.engineConfig.l2BlockTimeSeconds
    || BigInt(persisted.maxSequencerDriftSeconds) !== authenticated.engineConfig.maxSequencerDriftSeconds
    || BigInt(persisted.maxL1OriginLagBlocks) !== authenticated.engineConfig.maxL1OriginLagBlocks
    || persisted.originMaxTransactionsPerBlock !== authenticated.derivationConfig.originMaxTransactionsPerBlock
    || BigInt(persisted.originMaxGasPerBlock) !== authenticated.derivationConfig.originMaxGasPerBlock
    || BigInt(persisted.maxForcedCallGas) !== authenticated.derivationConfig.maxForcedCallGas
    || BigInt(persisted.batchCodecVersion) !== authenticated.derivationConfig.batchCodecVersion
    || BigInt(persisted.batchCompressionVersion) !== authenticated.derivationConfig.batchCompressionVersion
  ) {
    throw new Error(`SystemConfig changed inside open batch ${batchNumber}`);
  }
}

function assertSameConsensusContext(
  persisted: OriginConsensusContextJson,
  reproved: OriginConsensusContextJson,
  l2BlockNumber: bigint,
): void {
  const left = consensusContextFingerprint(persisted);
  const right = consensusContextFingerprint(reproved);
  if (left !== right) {
    throw new Error(`Persisted consensus context for L2 block ${l2BlockNumber} differs from authenticated L1 evidence`);
  }
}

function consensusContextFingerprint(context: OriginConsensusContextJson): string {
  return JSON.stringify([
    context.schema,
    context.batchNumber,
    context.batchStartL2Block,
    context.configVersion,
    context.configHash.toLowerCase(),
    context.blocksPerBatch,
    context.l2BlockGasLimit,
    context.l2BlockTimeSeconds,
    context.maxSequencerDriftSeconds,
    context.maxL1OriginLagBlocks,
    context.originMaxTransactionsPerBlock,
    context.originMaxGasPerBlock,
    context.maxForcedCallGas,
    context.batchCodecVersion,
    context.batchCompressionVersion,
    context.l1Header.number,
    context.l1Header.hash.toLowerCase(),
    context.l1Header.stateRoot.toLowerCase(),
    context.l1Header.timestamp,
    context.l1Header.gasLimit,
    context.l1Header.prevRandao.toLowerCase(),
    context.l1Header.parentBeaconBlockRoot.toLowerCase(),
  ]);
}
