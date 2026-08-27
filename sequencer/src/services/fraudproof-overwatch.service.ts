import { ethers } from 'ethers';
import { MerkleTree } from 'merkletreejs';
import { Pool } from 'pg';
import { logger } from '../utils/logger';
import { BatchArtifactStore } from './batch-artifact-store.service';

const ZERO_HASH = ethers.ZeroHash;
const BATCH_ROTATION_BLOCKS = BigInt(process.env.FRAUDPROOF_BATCH_BLOCKS || '100');
const NATIVE_CORE_PATH = process.env.TEQOIN_CORE_NATIVE_PATH || '/data/TeQoin/teqoin-core';

type Severity = 'ok' | 'warning' | 'critical';
type CheckName =
  | 'latest_l1_committed_batch'
  | 'latest_l2_canonical_head'
  | 'batch_number_continuity'
  | 'l2_block_continuity'
  | 'state_root_chain'
  | 'transactions_root'
  | 'withdrawals_root'
  | 'batch_wire_codec'
  | 'batch_compression_artifact'
  | 'batch_availability'
  | 'challenge_window_status';

export interface FraudProofOverwatchFinding {
  check: CheckName;
  severity: Severity;
  batchNumber?: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface FraudProofOverwatchReport {
  ok: boolean;
  checkedAt: string;
  l1BlockNumber: number;
  l2Head: number;
  latestL1Batch: string;
  latestSubmittedL2Block: string;
  batchLagBlocks: string;
  checkedBatches: number;
  compression?: {
    batches: number;
    rawBytes: number;
    compressedBytes: number;
    weightedRatio: number;
    bestBatchRatio: number | null;
    worstBatchRatio: number | null;
  };
  findings: FraudProofOverwatchFinding[];
}

interface DbBatchRow {
  batch_number: string;
  l2_start_block: string;
  l2_end_block: string;
  state_root: string;
  pre_state_root: string | null;
  post_state_root: string | null;
  transactions_root: string;
  withdrawals_root: string | null;
  wire_hash: string | null;
  wire_size: string | null;
  submitted: boolean;
  l1_tx_hash: string | null;
  submitted_at: Date | null;
}

interface SnapshotWithdrawalRow {
  withdrawal_id: string;
  token_address: string;
  recipient: string;
  amount: string;
}

interface DbBatchArtifactRow {
  batch_number: string;
  wire_hash: string;
  wire_size: string;
  codec_version: number;
  codec_source: string;
  raw_data: Buffer;
  compression_algorithm: string | null;
  compressed_data: Buffer | null;
  compressed_size: string | null;
  compression_ratio: number | null;
}

interface NativeCore {
  buildTreeWithAllProofs(withdrawals: Array<{
    withdrawalId: string;
    tokenAddress: string;
    recipient: string;
    amount: string;
  }>): { root: string; leafCount: number };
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
  }>): { data: Buffer; hash: string; size: number; txCount: number; withdrawalCount: number };
  validateBatch(data: Buffer): { valid: boolean; errors: string[] };
  compressBest?(data: Buffer): { algorithm: string; rawSize: number; compressedSize: number; ratio: number };
  compressBrotli?(data: Buffer): { algorithm: string; rawSize: number; compressedSize: number; ratio: number };
}

const SEQUENCER_FACET_ABI = [
  'function getLatestBatchNumber() external view returns (uint256)',
  'function getLatestL2Block() external view returns (uint256)',
  'function getStateCommitment(uint256 batchNumber) external view returns (uint256 l2StartBlock, uint256 l2EndBlock, bytes32 preStateRoot, bytes32 postStateRoot, bytes32 transactionsRoot, bytes32 withdrawalsRoot, uint256 timestamp, address sequencer, bool exists)',
];

const BRIDGE_FACET_ABI = [
  'function getChallengePeriod() external view returns (uint256)',
];

export class FraudProofOverwatchService {
  private readonly l1Provider: ethers.JsonRpcProvider;
  private readonly l2Provider: ethers.JsonRpcProvider;
  private readonly sequencerFacet: ethers.Contract;
  private readonly bridgeFacet: ethers.Contract;
  private readonly nativeCore: NativeCore | null;
  private readonly artifactStore = new BatchArtifactStore();

  constructor(
    private readonly pool: Pool,
    private readonly options: {
      l1RpcUrl: string;
      l2RpcUrl: string;
      diamondAddress: string;
      recentBatches: number;
    }
  ) {
    this.l1Provider = new ethers.JsonRpcProvider(options.l1RpcUrl);
    this.l2Provider = new ethers.JsonRpcProvider(options.l2RpcUrl);
    this.sequencerFacet = new ethers.Contract(options.diamondAddress, SEQUENCER_FACET_ABI, this.l1Provider);
    this.bridgeFacet = new ethers.Contract(options.diamondAddress, BRIDGE_FACET_ABI, this.l1Provider);

    try {
      this.nativeCore = require(NATIVE_CORE_PATH) as NativeCore;
    } catch (error: any) {
      logger.warn('[FRAUDPROOF-OVERWATCH] Native core unavailable; codec/compression checks downgraded', {
        nativePath: NATIVE_CORE_PATH,
        error: error?.message || String(error),
      });
      this.nativeCore = null;
    }
  }

  async runOnce(): Promise<FraudProofOverwatchReport> {
    const findings: FraudProofOverwatchFinding[] = [];
    const add = (finding: FraudProofOverwatchFinding) => findings.push(finding);

    const [l1BlockNumber, l2Head, latestL1BatchRaw, latestSubmittedL2Raw, challengePeriodRaw] = await Promise.all([
      this.l1Provider.getBlockNumber(),
      this.l2Provider.getBlockNumber(),
      this.sequencerFacet.getLatestBatchNumber() as Promise<bigint>,
      this.sequencerFacet.getLatestL2Block() as Promise<bigint>,
      this.bridgeFacet.getChallengePeriod() as Promise<bigint>,
    ]);

    const latestL1Batch = BigInt(latestL1BatchRaw);
    const latestSubmittedL2Block = BigInt(latestSubmittedL2Raw);
    const batchLagBlocks = BigInt(l2Head) - latestSubmittedL2Block;

    add({
      check: 'latest_l1_committed_batch',
      severity: latestL1Batch > 0n ? 'ok' : 'critical',
      message: latestL1Batch > 0n ? 'L1 has a latest committed batch' : 'No L1 committed batch found',
      details: { latestL1Batch: latestL1Batch.toString(), latestSubmittedL2Block: latestSubmittedL2Block.toString() },
    });

    add({
      check: 'latest_l2_canonical_head',
      severity: batchLagBlocks <= 150n ? 'ok' : batchLagBlocks <= 500n ? 'warning' : 'critical',
      message: `L2 head is ${batchLagBlocks.toString()} block(s) ahead of latest committed batch`,
      details: { l2Head, latestSubmittedL2Block: latestSubmittedL2Block.toString() },
    });

    const batches = await this.fetchRecentLocalBatches(latestL1Batch, this.options.recentBatches);
    const compressionStats = { batches: 0, rawBytes: 0, compressedBytes: 0, ratios: [] as number[] };

    let previousOnChain: any | null = null;
    for (const batch of batches) {
      const batchNumber = BigInt(batch.batch_number);
      const onChain = await this.getOnChainCommitment(batchNumber);

      if (!onChain.exists) {
        add({
          check: 'batch_availability',
          severity: 'critical',
          batchNumber: batch.batch_number,
          message: 'Local submitted batch is missing from L1 state commitments',
        });
        continue;
      }

      this.checkBatchContinuity(batch, onChain, previousOnChain, add);
      await this.checkStateRoots(batch, onChain, add);
      const blockData = await this.fetchBatchBlocks(BigInt(batch.l2_start_block), BigInt(batch.l2_end_block));
      const txHashes = blockData.flatMap((block) => block.transactions || []);
      const computedTxRoot = computeTransactionsRoot(txHashes);
      const expectedTxRoot = normalizeHash(onChain.transactionsRoot);

      add({
        check: 'transactions_root',
        severity: computedTxRoot === expectedTxRoot ? 'ok' : 'critical',
        batchNumber: batch.batch_number,
        message: computedTxRoot === expectedTxRoot ? 'transactionsRoot matches reconstructed L2 transaction hash set' : 'transactionsRoot mismatch',
        details: { computedTxRoot, expectedTxRoot, txCount: txHashes.length },
      });

      const withdrawals = await this.fetchWithdrawalSnapshot(batchNumber);
      const computedWithdrawalsRoot = this.computeWithdrawalsRoot(withdrawals);
      const expectedWithdrawalsRoot = normalizeHash(onChain.withdrawalsRoot);
      add({
        check: 'withdrawals_root',
        severity: computedWithdrawalsRoot === expectedWithdrawalsRoot ? 'ok' : 'critical',
        batchNumber: batch.batch_number,
        message: computedWithdrawalsRoot === expectedWithdrawalsRoot ? 'withdrawalsRoot matches persisted withdrawal snapshot' : 'withdrawalsRoot mismatch',
        details: { computedWithdrawalsRoot, expectedWithdrawalsRoot, withdrawalCount: withdrawals.length },
      });

      const persistedArtifact = await this.fetchBatchArtifact(batchNumber);
      const objectStoreVerification = await this.artifactStore.verify(batchNumber);
      const hasAvailableArtifact = Boolean(persistedArtifact) && objectStoreVerification.ok;
      add({
        check: 'batch_availability',
        severity: hasAvailableArtifact ? 'ok' : persistedArtifact ? 'critical' : 'warning',
        batchNumber: batch.batch_number,
        message: hasAvailableArtifact
          ? 'Persisted DB artifact and signed object-store manifest are available and valid'
          : persistedArtifact
            ? 'DB artifact exists but signed object-store manifest/files failed verification'
            : 'Persisted batch artifact missing; falling back to L2 RPC reconstruction for legacy batch',
        details: persistedArtifact ? {
          wireHash: persistedArtifact.wire_hash,
          wireSize: persistedArtifact.wire_size,
          codecSource: persistedArtifact.codec_source,
          compressedSize: persistedArtifact.compressed_size,
          objectStoreOk: objectStoreVerification.ok,
          remoteChecked: objectStoreVerification.remoteChecked,
          objectStoreErrors: objectStoreVerification.errors,
          manifestHash: objectStoreVerification.manifest?.manifestHash || null,
          artifactSigner: objectStoreVerification.manifest?.signer || null,
        } : undefined,
      });

      const artifact = this.buildWireArtifact(batchNumber, batch, onChain, blockData, txHashes, withdrawals, persistedArtifact);
      if (artifact) {
        add({
          check: 'batch_wire_codec',
          severity: artifact.valid && artifact.hashMatches && artifact.sizeMatches && artifact.persistedRawValid ? 'ok' : 'critical',
          batchNumber: batch.batch_number,
          message: artifact.valid && artifact.hashMatches && artifact.sizeMatches && artifact.persistedRawValid
            ? 'Rust batch codec validates reconstructed and persisted artifact metadata'
            : 'Rust batch codec metadata mismatch',
          details: artifact,
        });

        if (artifact.compression) {
          compressionStats.batches += 1;
          compressionStats.rawBytes += artifact.compression.rawSize;
          compressionStats.compressedBytes += artifact.compression.compressedSize;
          compressionStats.ratios.push(artifact.compression.ratio);
          add({
            check: 'batch_compression_artifact',
            severity: artifact.compression.ratio <= 0.95 ? 'ok' : 'warning',
            batchNumber: batch.batch_number,
            message: `Compression ratio ${artifact.compression.ratio.toFixed(4)} using ${artifact.compression.algorithm}`,
            details: artifact.compression,
          });
        }
      } else {
        add({
          check: 'batch_wire_codec',
          severity: 'warning',
          batchNumber: batch.batch_number,
          message: 'Skipped codec/compression checks because native core is unavailable',
        });
      }

      const now = Math.floor(Date.now() / 1000);
      const challengeEndsAt = Number(onChain.timestamp + BigInt(challengePeriodRaw));
      add({
        check: 'challenge_window_status',
        severity: 'ok',
        batchNumber: batch.batch_number,
        message: now < challengeEndsAt ? 'Challenge window is active' : 'Challenge window has expired',
        details: {
          submittedAt: onChain.timestamp.toString(),
          challengePeriodSeconds: challengePeriodRaw.toString(),
          challengeEndsAt,
          remainingSeconds: Math.max(0, challengeEndsAt - now),
        },
      });

      previousOnChain = onChain;
    }

    const report: FraudProofOverwatchReport = {
      ok: findings.every((finding) => finding.severity !== 'critical'),
      checkedAt: new Date().toISOString(),
      l1BlockNumber,
      l2Head,
      latestL1Batch: latestL1Batch.toString(),
      latestSubmittedL2Block: latestSubmittedL2Block.toString(),
      batchLagBlocks: batchLagBlocks.toString(),
      checkedBatches: batches.length,
      findings,
    };

    if (compressionStats.batches > 0) {
      report.compression = {
        batches: compressionStats.batches,
        rawBytes: compressionStats.rawBytes,
        compressedBytes: compressionStats.compressedBytes,
        weightedRatio: compressionStats.compressedBytes / Math.max(1, compressionStats.rawBytes),
        bestBatchRatio: Math.min(...compressionStats.ratios),
        worstBatchRatio: Math.max(...compressionStats.ratios),
      };
    }

    return report;
  }

  private async fetchRecentLocalBatches(latestL1Batch: bigint, limit: number): Promise<DbBatchRow[]> {
    const result = await this.pool.query(
      `SELECT *
       FROM batches
       WHERE submitted = TRUE
         AND batch_number <= $1
       ORDER BY batch_number DESC
       LIMIT $2`,
      [latestL1Batch.toString(), limit]
    );
    return result.rows.reverse();
  }

  private async fetchWithdrawalSnapshot(batchNumber: bigint): Promise<SnapshotWithdrawalRow[]> {
    const result = await this.pool.query(
      `SELECT w.withdrawal_id, w.token_address, w.recipient, w.amount
       FROM batch_withdrawals bw
       JOIN withdrawals w ON w.withdrawal_id = bw.withdrawal_id
       WHERE bw.batch_number = $1
       ORDER BY bw.position ASC`,
      [batchNumber.toString()]
    );
    return result.rows;
  }

  private async fetchBatchArtifact(batchNumber: bigint): Promise<DbBatchArtifactRow | null> {
    const result = await this.pool.query(
      `SELECT * FROM batch_artifacts WHERE batch_number = $1`,
      [batchNumber.toString()]
    );
    return result.rows[0] || null;
  }

  private async getOnChainCommitment(batchNumber: bigint): Promise<{
    l2StartBlock: bigint;
    l2EndBlock: bigint;
    preStateRoot: string;
    postStateRoot: string;
    transactionsRoot: string;
    withdrawalsRoot: string;
    timestamp: bigint;
    sequencer: string;
    exists: boolean;
  }> {
    const commitment = await this.sequencerFacet.getStateCommitment(batchNumber) as [bigint, bigint, string, string, string, string, bigint, string, boolean];
    return {
      l2StartBlock: BigInt(commitment[0]),
      l2EndBlock: BigInt(commitment[1]),
      preStateRoot: normalizeHash(commitment[2]),
      postStateRoot: normalizeHash(commitment[3]),
      transactionsRoot: normalizeHash(commitment[4]),
      withdrawalsRoot: normalizeHash(commitment[5]),
      timestamp: BigInt(commitment[6]),
      sequencer: commitment[7],
      exists: Boolean(commitment[8]),
    };
  }

  private checkBatchContinuity(
    batch: DbBatchRow,
    onChain: Awaited<ReturnType<FraudProofOverwatchService['getOnChainCommitment']>>,
    previousOnChain: Awaited<ReturnType<FraudProofOverwatchService['getOnChainCommitment']>> | null,
    add: (finding: FraudProofOverwatchFinding) => void
  ): void {
    const batchNumber = BigInt(batch.batch_number);
    const expectedEnd = batchNumber * BATCH_ROTATION_BLOCKS;
    const expectedStart = expectedEnd - BATCH_ROTATION_BLOCKS + 1n;
    const numberOk = onChain.l2StartBlock === expectedStart && onChain.l2EndBlock === expectedEnd;

    add({
      check: 'batch_number_continuity',
      severity: numberOk ? 'ok' : 'critical',
      batchNumber: batch.batch_number,
      message: numberOk ? 'Batch number maps to expected 100-block L2 range' : 'Batch number/range mismatch',
      details: {
        expectedStart: expectedStart.toString(),
        expectedEnd: expectedEnd.toString(),
        onChainStart: onChain.l2StartBlock.toString(),
        onChainEnd: onChain.l2EndBlock.toString(),
      },
    });

    const localContinuityOk = BigInt(batch.l2_start_block) === onChain.l2StartBlock && BigInt(batch.l2_end_block) === onChain.l2EndBlock;
    add({
      check: 'l2_block_continuity',
      severity: localContinuityOk ? 'ok' : 'critical',
      batchNumber: batch.batch_number,
      message: localContinuityOk ? 'Local DB batch range matches L1 commitment' : 'Local DB batch range diverges from L1 commitment',
      details: { localStart: batch.l2_start_block, localEnd: batch.l2_end_block },
    });

    if (previousOnChain) {
      const chained = onChain.l2StartBlock === previousOnChain.l2EndBlock + 1n
        && onChain.preStateRoot === previousOnChain.postStateRoot;
      add({
        check: 'state_root_chain',
        severity: chained ? 'ok' : 'critical',
        batchNumber: batch.batch_number,
        message: chained ? 'preStateRoot chains from previous postStateRoot' : 'State root chain or block continuity broke against previous checked batch',
        details: {
          previousEnd: previousOnChain.l2EndBlock.toString(),
          currentStart: onChain.l2StartBlock.toString(),
          previousPostStateRoot: previousOnChain.postStateRoot,
          currentPreStateRoot: onChain.preStateRoot,
        },
      });
    }
  }

  private async checkStateRoots(
    batch: DbBatchRow,
    onChain: Awaited<ReturnType<FraudProofOverwatchService['getOnChainCommitment']>>,
    add: (finding: FraudProofOverwatchFinding) => void
  ): Promise<void> {
    const [preBlock, postBlock] = await Promise.all([
      this.fetchRawBlock(onChain.l2StartBlock - 1n),
      this.fetchRawBlock(onChain.l2EndBlock),
    ]);
    const preRoot = normalizeHash(preBlock.stateRoot);
    const postRoot = normalizeHash(postBlock.stateRoot);
    const rootsOk = preRoot === onChain.preStateRoot && postRoot === onChain.postStateRoot;
    add({
      check: 'state_root_chain',
      severity: rootsOk ? 'ok' : 'critical',
      batchNumber: batch.batch_number,
      message: rootsOk ? 'L1 state commitment matches canonical L2 pre/post block state roots' : 'L1 state commitment does not match L2 canonical state roots',
      details: { preRoot, postRoot, onChainPre: onChain.preStateRoot, onChainPost: onChain.postStateRoot },
    });
  }

  private async fetchBatchBlocks(startBlock: bigint, endBlock: bigint): Promise<any[]> {
    const blocks: any[] = [];
    const concurrency = Math.max(1, Number(process.env.FRAUDPROOF_OVERWATCH_BLOCK_CONCURRENCY || '25'));
    const numbers: bigint[] = [];
    for (let block = startBlock; block <= endBlock; block += 1n) numbers.push(block);

    for (let offset = 0; offset < numbers.length; offset += concurrency) {
      const chunk = numbers.slice(offset, offset + concurrency);
      const fetched = await Promise.all(chunk.map((blockNumber) => this.fetchRawBlock(blockNumber)));
      blocks.push(...fetched);
    }

    return blocks;
  }

  private async fetchRawBlock(blockNumber: bigint): Promise<any> {
    const block = await this.l2Provider.send('eth_getBlockByNumber', [ethers.toBeHex(blockNumber), false]);
    if (!block) {
      throw new Error(`Missing canonical L2 block ${blockNumber.toString()}`);
    }
    return block;
  }

  private computeWithdrawalsRoot(withdrawals: SnapshotWithdrawalRow[]): string {
    if (this.nativeCore) {
      return normalizeHash(this.nativeCore.buildTreeWithAllProofs(withdrawals.map((withdrawal) => ({
        withdrawalId: withdrawal.withdrawal_id,
        tokenAddress: withdrawal.token_address,
        recipient: withdrawal.recipient,
        amount: withdrawal.amount,
      }))).root);
    }

    if (withdrawals.length === 0) return ZERO_HASH;
    const leaves = withdrawals.map((withdrawal) => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
      ['bytes32', 'address', 'address', 'uint256'],
      [withdrawal.withdrawal_id, withdrawal.token_address, withdrawal.recipient, withdrawal.amount]
    )));
    const tree = new MerkleTree(leaves.map((leaf) => Buffer.from(leaf.slice(2), 'hex')), ethers.keccak256, { sortPairs: true });
    return tree.getHexRoot();
  }

  private buildWireArtifact(
    batchNumber: bigint,
    batch: DbBatchRow,
    onChain: Awaited<ReturnType<FraudProofOverwatchService['getOnChainCommitment']>>,
    blocks: any[],
    txHashes: string[],
    withdrawals: SnapshotWithdrawalRow[],
    persistedArtifact: DbBatchArtifactRow | null
  ): null | {
    valid: boolean;
    validationErrors: string[];
    encodedHash: string;
    persistedWireHash: string | null;
    hashMatches: boolean;
    encodedSize: number;
    persistedWireSize: number | null;
    sizeMatches: boolean;
    persistedRawValid: boolean;
    source: string;
    compression: null | { algorithm: string; rawSize: number; compressedSize: number; ratio: number; savedBytes: number };
  } {
    if (!this.nativeCore) return null;
    const endBlock = blocks[blocks.length - 1];
    const txBuffers = txHashes.map((hash) => Buffer.from(hash.slice(2), 'hex'));
    const encoded = this.nativeCore.encodeBatch({
      batchNumber: Number(batchNumber),
      l2StartBlock: Number(onChain.l2StartBlock),
      l2EndBlock: Number(onChain.l2EndBlock),
      timestamp: Number(BigInt(endBlock.timestamp)),
      preStateRoot: onChain.preStateRoot,
      postStateRoot: onChain.postStateRoot,
      transactionsRoot: onChain.transactionsRoot,
      withdrawalsRoot: onChain.withdrawalsRoot,
    }, txBuffers, withdrawals.map((withdrawal) => ({
      withdrawalId: withdrawal.withdrawal_id,
      tokenAddress: withdrawal.token_address,
      recipient: withdrawal.recipient,
      amount: withdrawal.amount,
    })));
    const validation = this.nativeCore.validateBatch(encoded.data);
    const persistedWireHash = batch.wire_hash ? normalizeHash(batch.wire_hash) : null;
    const persistedWireSize = batch.wire_size ? Number(batch.wire_size) : null;
    const persistedRawHash = persistedArtifact
      ? normalizeHash(ethers.keccak256(persistedArtifact.raw_data))
      : null;
    const persistedRawValidation = persistedArtifact
      ? this.nativeCore.validateBatch(persistedArtifact.raw_data)
      : { valid: true, errors: [] as string[] };
    const compressor = this.nativeCore.compressBest || this.nativeCore.compressBrotli;
    const compressed = compressor ? compressor(encoded.data) : null;

    return {
      valid: validation.valid,
      validationErrors: [
        ...(validation.errors || []),
        ...(persistedRawValidation.valid ? [] : persistedRawValidation.errors || []),
      ],
      encodedHash: normalizeHash(encoded.hash),
      persistedWireHash,
      hashMatches: persistedWireHash ? normalizeHash(encoded.hash) === persistedWireHash : false,
      encodedSize: encoded.size,
      persistedWireSize,
      sizeMatches: persistedWireSize !== null ? encoded.size === persistedWireSize : false,
      persistedRawValid: persistedArtifact
        ? persistedRawValidation.valid && persistedRawHash === normalizeHash(persistedArtifact.wire_hash)
        : true,
      source: 'rust',
      compression: compressed ? {
        algorithm: compressed.algorithm,
        rawSize: compressed.rawSize,
        compressedSize: compressed.compressedSize,
        ratio: compressed.ratio,
        savedBytes: compressed.rawSize - compressed.compressedSize,
      } : null,
    };
  }
}

export function computeTransactionsRoot(transactionHashes: readonly string[]): string {
  if (transactionHashes.length === 0) return ethers.keccak256(new Uint8Array());
  const leaves = transactionHashes.map((hash) => {
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error(`Invalid tx hash ${hash}`);
    return Buffer.from(ethers.keccak256(Buffer.from(hash.slice(2), 'hex')).slice(2), 'hex');
  });
  const tree = new MerkleTree(leaves, ethers.keccak256, { sortPairs: true });
  return tree.getHexRoot();
}

function normalizeHash(value: string): string {
  return value.toLowerCase();
}
