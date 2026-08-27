import { ethers } from 'ethers';
import { closeDatabase, initDatabase } from '../database/connection';
import { CandidateSettlementRepository } from '../database/candidate-settlement.repository';
import {
  CandidateV5L1VerificationResult,
  runCandidateV5L1Verifier,
} from '../services/candidate-v5-l1-verifier.service';
import {
  checkpointL2Anchor,
  loadAndVerifyCheckpoint,
} from '../services/testnet-hardfork-checkpoint';

const GENESIS_PARENT_HASH = ethers.id('TEQOIN_BATCH_GENESIS_V5').toLowerCase();
const BATCH_RECORD_TUPLE = [
  'bytes32 headerHash', 'bytes32 postStateRoot', 'bytes32 transactionsRoot',
  'bytes32 withdrawalsRoot', 'bytes32 executionTraceRoot', 'bytes32 daCommitment',
  'bytes32 compressedDataHash', 'bytes32 uncompressedDataHash', 'bytes32 configHash',
  'bytes32 l1OriginHash', 'uint256 transactionCount', 'uint256 withdrawalCount',
  'uint256 traceLength', 'uint256 forcedTransactionsConsumed', 'uint256 l2StartBlock',
  'uint256 l2EndBlock', 'uint256 l1OriginNumber', 'uint256 configVersion',
  'uint256 compressedByteSize', 'uint256 uncompressedByteSize', 'uint64 submittedAt',
  'uint64 challengeDeadline', 'address proposer', 'uint32 codecVersion',
  'uint32 compressionVersion', 'uint8 daMode', 'uint8 daBlobCount', 'uint8 status',
  'uint256 forcedQueueStart', 'bytes32 forcedTransactionsRoot',
  'uint256 forcedTransactionCount', 'bytes32 l2EndBlockHash',
  'bytes32 l2MessagePasserStorageRoot',
].join(',');
const ABI = [`function batchRecord(uint256 batchNumber) view returns ((${BATCH_RECORD_TUPLE}))`];
const SYSTEM_CONFIG_ABI = [
  'function configHashAtVersion(uint256 version) view returns (bytes32)',
  'function l1OriginLimitsAtVersion(uint256 version) view returns (uint32 maxTransactions,uint64 maxGas,uint64 maximumForcedCallGas)',
];

interface Arguments {
  batchNumber: bigint;
  markVerified: boolean;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const { getConfig } = await import('../config/config');
  const config = getConfig();
  if (!config.settlement.checkpointManifestPath || !config.settlement.checkpointManifestHash) {
    throw new Error('Candidate V5 verification requires a pinned checkpoint');
  }
  // Until the independently reviewed queue-progress rule is merged, only the
  // first post-fork batch can safely derive its event boundary directly from
  // the immutable checkpoint. Later batches fail closed rather than trusting
  // a local DB cursor.
  if (args.batchNumber !== 1n) {
    throw new Error('Multi-batch L1 event-cursor chaining is not activated; verify batch 1 only');
  }
  const checkpoint = loadAndVerifyCheckpoint(
    config.settlement.checkpointManifestPath,
    config.settlement.checkpointManifestHash,
  );
  if (checkpoint.epochId !== config.settlement.epochId) throw new Error('Checkpoint epoch mismatch');

  await initDatabase(config.database.url);
  const repository = new CandidateSettlementRepository();
  const provider = new ethers.JsonRpcProvider(config.l1.rpcUrl, config.l1.chainId, { staticNetwork: true });
  try {
    const [submission, lifecycle] = await Promise.all([
      repository.getSubmission(config.settlement.epochId, args.batchNumber),
      repository.getLifecycle(config.settlement.epochId, args.batchNumber),
    ]);
    if (!submission || !lifecycle) throw new Error('Missing candidate submission or Blob lifecycle');
    if (!['CONFIRMED', 'VERIFIED'].includes(lifecycle.state) || !lifecycle.txHash) {
      throw new Error(`Candidate batch lifecycle must be CONFIRMED, not ${lifecycle.state}`);
    }
    const contract = new ethers.Contract(config.l1.diamondAddress, ABI, provider);
    const rawRecord = await contract.batchRecord(args.batchNumber);
    const onchain = rawRecord[0] ?? rawRecord;
    const configVersion = BigInt(onchain.configVersion ?? onchain[17]);
    const committedConfigHash = normalizeHash(onchain.configHash ?? onchain[8], 'configHash');
    const systemConfig = new ethers.Contract(checkpoint.postFork.systemConfig, SYSTEM_CONFIG_ABI, provider);
    const [canonicalConfigHashRaw, checkpointConfigHashRaw, originLimits] = await Promise.all([
      systemConfig.configHashAtVersion(configVersion),
      systemConfig.configHashAtVersion(BigInt(checkpoint.postFork.systemConfigVersion)),
      systemConfig.l1OriginLimitsAtVersion(configVersion),
    ]);
    const canonicalConfigHash = normalizeHash(canonicalConfigHashRaw, 'canonicalConfigHash');
    if (canonicalConfigHash !== committedConfigHash) {
      throw new Error('Batch configHash does not match its canonical SystemConfig version');
    }
    if (
      normalizeHash(checkpointConfigHashRaw, 'checkpointConfigHash')
        !== checkpoint.postFork.systemConfigHash.toLowerCase()
    ) throw new Error('Signed checkpoint SystemConfig anchor is not canonical on L1');
    const maxOriginTransactions = Number(originLimits.maxTransactions ?? originLimits[0]);
    const maxOriginGas = BigInt(originLimits.maxGas ?? originLimits[1]);
    const maxForcedCallGas = BigInt(originLimits.maximumForcedCallGas ?? originLimits[2]);
    assertOriginLimits(maxOriginTransactions, maxOriginGas, maxForcedCallGas);

    const beaconUrls = parseBeaconUrls();
    const result = await runCandidateV5L1Verifier({
      provider,
      beaconUrls,
      batchTransactionHash: lifecycle.txHash,
      expectedFirstParent: checkpoint.l1Origin.scanStartL1ParentHash,
      verifierBinary: process.env.TEQOIN_L1_V5_VERIFIER_BIN,
      maximumBlocks: parseBoundedInteger(process.env.L1_V5_VERIFIER_MAX_BLOCKS || '2048', 1, 8192),
      context: {
        l1ChainId: BigInt(checkpoint.postFork.l1ChainId),
        l2ChainId: checkpointL2Anchor(checkpoint).l2ChainId,
        settlementContract: checkpoint.postFork.settlementContract,
        l2Bridge: checkpoint.postFork.l2Bridge,
        previousBatchHash: GENESIS_PARENT_HASH,
        previousDepositSource: checkpoint.l1Origin.previousDepositSource,
        eventScanStart: BigInt(checkpoint.l1Origin.scanStartL1Block),
        originMaxTransactionsPerBlock: maxOriginTransactions,
        originMaxGasPerBlock: maxOriginGas,
      },
    });
    assertVerificationMatchesCandidateState({ result, submission, lifecycle, onchain });

    if (args.markVerified) {
      if (!submission.artifact_manifest_hash) {
        throw new Error('Candidate artifact manifest must be persisted before VERIFIED');
      }
      await repository.markVerified({
        epochId: config.settlement.epochId,
        batchNumber: args.batchNumber,
        manifestHash: String(submission.artifact_manifest_hash),
        verification: result as unknown as Record<string, unknown>,
      });
    }
    console.log(JSON.stringify({
      ok: true,
      markedVerified: args.markVerified,
      epochId: config.settlement.epochId,
      batchNumber: args.batchNumber.toString(),
      result,
    }, null, 2));
  } finally {
    await provider.destroy();
    await closeDatabase();
  }
}

function assertOriginLimits(maxTransactions: number, maxGas: bigint, maxForcedCallGas: bigint): void {
  if (!Number.isSafeInteger(maxTransactions) || maxTransactions < 2 || maxTransactions > 256) {
    throw new Error('Batch SystemConfig origin transaction limit is outside the consensus range');
  }
  if (maxForcedCallGas < 21_000n || maxForcedCallGas > 5_000_000n) {
    throw new Error('Batch SystemConfig forced-call gas limit is outside the consensus range');
  }
  if (maxGas < maxForcedCallGas * 2n || maxGas > 100_000_000n) {
    throw new Error('Batch SystemConfig origin gas budget cannot admit two maximum forced calls');
  }
}

export function assertVerificationMatchesCandidateState(input: {
  result: CandidateV5L1VerificationResult;
  submission: any;
  lifecycle: { txHash: string | null; headerHash: string | null; blobVersionedHashes: string[] };
  onchain: any;
}): void {
  const { result, submission, lifecycle, onchain } = input;
  const header = typeof submission.header_json === 'string'
    ? JSON.parse(submission.header_json)
    : submission.header_json;
  const comparisons: Array<[string, unknown, unknown, 'hash' | 'decimal']> = [
    ['batchNumber', result.batchNumber, submission.batch_number, 'decimal'],
    ['l2StartBlock', result.l2StartBlock, submission.l2_start_block, 'decimal'],
    ['l2EndBlock', result.l2EndBlock, submission.l2_end_block, 'decimal'],
    ['headerHash', result.headerHash, submission.header_hash, 'hash'],
    ['outputRoot', result.outputRoot, submission.output_root, 'hash'],
    ['compressedDataHash', result.compressedDataHash, submission.compressed_hash, 'hash'],
    ['compressedByteSize', result.compressedByteSize, submission.compressed_size, 'decimal'],
    ['uncompressedDataHash', result.uncompressedDataHash, header.uncompressedDataHash, 'hash'],
    ['uncompressedByteSize', result.uncompressedByteSize, header.uncompressedByteSize, 'decimal'],
    ['transactionsRoot', result.transactionsRoot, onchain.transactionsRoot ?? onchain[2], 'hash'],
    ['withdrawalsRoot', result.withdrawalsRoot, onchain.withdrawalsRoot ?? onchain[3], 'hash'],
    ['forcedTransactionsRoot', result.forcedTransactionsRoot, onchain.forcedTransactionsRoot ?? onchain[29], 'hash'],
    ['postStateRoot', result.postStateRoot, onchain.postStateRoot ?? onchain[1], 'hash'],
    ['l1OriginHash', result.l1OriginHash, onchain.l1OriginHash ?? onchain[9], 'hash'],
    ['transactionCount', result.transactionCount, onchain.transactionCount ?? onchain[10], 'decimal'],
    ['withdrawalCount', result.withdrawalCount, onchain.withdrawalCount ?? onchain[11], 'decimal'],
    ['forcedTransactionCount', result.forcedTransactionCount, onchain.forcedTransactionCount ?? onchain[30], 'decimal'],
    ['l1OriginNumber', result.l1OriginNumber, onchain.l1OriginNumber ?? onchain[16], 'decimal'],
    ['codecVersion', result.codecVersion, onchain.codecVersion ?? onchain[23], 'decimal'],
    ['compressionVersion', result.compressionVersion, onchain.compressionVersion ?? onchain[24], 'decimal'],
    ['blobCount', result.blobCount, onchain.daBlobCount ?? onchain[26], 'decimal'],
  ];
  for (const [field, actual, expected, kind] of comparisons) {
    const matches = kind === 'hash'
      ? normalizeHash(actual, field) === normalizeHash(expected, field)
      : BigInt(String(actual)) === BigInt(String(expected));
    if (!matches) throw new Error(`Independent L1 verification ${field} mismatch`);
  }
  if (normalizeHash(result.batchTransactionHash, 'batchTransactionHash') !== normalizeHash(lifecycle.txHash, 'txHash')) {
    throw new Error('Independent verification transaction hash differs from lifecycle');
  }
  if (normalizeHash(result.headerHash, 'headerHash') !== normalizeHash(lifecycle.headerHash, 'lifecycle.headerHash')) {
    throw new Error('Independent verification header differs from lifecycle');
  }
  if (Number(result.blobCount) !== lifecycle.blobVersionedHashes.length) {
    throw new Error('Independent verification Blob count differs from lifecycle');
  }
  if (BigInt(onchain.daMode ?? onchain[25]) !== 2n) throw new Error('On-chain candidate batch is not Blob DA');
  if (normalizeHash(onchain.headerHash ?? onchain[0], 'onchain.headerHash') !== normalizeHash(result.headerHash, 'headerHash')) {
    throw new Error('On-chain candidate header differs from independent result');
  }
}

function parseArgs(values: string[]): Arguments {
  let batchNumber: bigint | null = null;
  let markVerified = false;
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value === '--mark-verified') markVerified = true;
    else if (value === '--batch') batchNumber = BigInt(values[++index] || '');
    else throw new Error(`Unknown argument ${value}`);
  }
  if (!batchNumber || batchNumber < 1n) throw new Error('Usage: --batch <positive integer> [--mark-verified]');
  return { batchNumber, markVerified };
}

function parseBeaconUrls(): string[] {
  const raw = process.env.L1_BEACON_API_URLS || process.env.L1_BEACON_API_URL || '';
  const urls = raw.split(',').map((value) => value.trim()).filter(Boolean);
  if (urls.length === 0) throw new Error('Missing L1_BEACON_API_URLS or L1_BEACON_API_URL');
  return urls;
}

function parseBoundedInteger(value: string, minimum: number, maximum: number): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`Expected integer ${minimum}-${maximum}`);
  }
  return parsed;
}

function normalizeHash(value: unknown, field: string): string {
  const normalized = String(value);
  if (!ethers.isHexString(normalized, 32)) throw new Error(`${field} is not bytes32`);
  return normalized.toLowerCase();
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
