import { ethers } from 'ethers';
import {
  BlockDerivationMetadataV1,
  FaultProofBatchCapacityError,
  FaultProofBatchV3Artifact,
  FaultProofBatchV3BuildContext,
  FaultProofBatchV3Builder,
  JsonRpcProviderLike,
  NativeFaultProofCodecV3,
} from './fault-proof-batch-v3-builder';
import { BlobDAArtifact, buildBlobDAArtifact } from './l1-blob-da.service';
import type {
  IncludedOriginBlock,
  L1SourcePositionJson,
  PreparedOriginBlock,
} from '../database/l1-origin.repository';

export interface NativeBatchHeaderV5 extends NativeFaultProofCodecV3 {
  compressZstd(data: Buffer): {
    data: Buffer;
    algorithm: string;
    rawSize: number;
    compressedSize: number;
    ratio: number;
  };
  buildExecutionTraceV1(stateHashes: string[]): { root: string; traceLength: number };
  buildBatchHeaderV5BlobJson(
    headerJson: string,
    uncompressedData: Buffer,
    compressedData: Buffer,
    blobVersionedHashes: string[],
  ): string;
  decodeBatchHeaderV5BlobCalldata(calldata: Buffer): string;
}

export interface CandidateBatchHeaderV5 {
  l2ChainId: string;
  l1ChainId: string;
  settlementContract: string;
  batchNumber: string;
  l2StartBlock: string;
  l2EndBlock: string;
  l1OriginNumber: string;
  l1OriginHash: string;
  parentBatchHash: string;
  preStateRoot: string;
  postStateRoot: string;
  l2EndBlockHash: string;
  l2MessagePasserStorageRoot: string;
  transactionsRoot: string;
  transactionCount: string;
  withdrawalsRoot: string;
  withdrawalCount: string;
  forcedQueueStart: string;
  forcedTransactionsConsumed: string;
  forcedTransactionsRoot: string;
  forcedTransactionCount: string;
  executionTraceRoot: string;
  traceLength: string;
  configVersion: string;
  configHash: string;
  codecVersion: string;
  compressionVersion: string;
  daMode: string;
  daCommitment: string;
  compressedDataHash: string;
  uncompressedDataHash: string;
  compressedByteSize: string;
  uncompressedByteSize: string;
  daBlobCount: string;
}

export interface CandidateBatchHeaderV5Result {
  header: CandidateBatchHeaderV5;
  headerHash: string;
  outputRoot: string;
  submitCalldata: string;
  blobVersionedHashes: string[];
}

export interface CandidateBatchV5BuildContext extends FaultProofBatchV3BuildContext {
  parentBatchHash: string;
  terminalMessagePasserProof?: {
    blockNumber: bigint;
    blockHash: string;
    stateRoot: string;
    storageRoot: string;
  };
}

export interface CandidateBatchV5Artifact {
  codec: FaultProofBatchV3Artifact;
  compression: {
    data: Buffer;
    algorithm: 'zstd';
    rawSize: number;
    compressedSize: number;
    ratio: number;
  };
  blob: BlobDAArtifact;
  trace: { root: string; traceLength: number; model: 'block-state-v1' };
  messagePasserStorageRoot: string;
  header: CandidateBatchHeaderV5Result;
}

interface RpcProof {
  address: string;
  storageHash: string;
}

interface RpcBlockIdentity {
  number: string;
  hash: string;
  stateRoot: string;
}

const MAX_BLOBS_PER_BATCH = 6;
const MAX_DATA_BYTES_PER_BLOB = 126_976;

export class CandidateBatchCapacityError extends Error {
  constructor(
    readonly violation: 'COMPRESSED_BYTES' | 'BLOB_COUNT',
    readonly compressedBytes: number,
    readonly maximumCompressedBytes: number,
  ) {
    super(
      `Candidate batch aggregate capacity exceeded: ${violation} `
      + `actual=${compressedBytes} maximum=${maximumCompressedBytes}`,
    );
    this.name = 'CandidateBatchCapacityError';
  }
}

export function isCandidateBatchCapacityError(
  error: unknown,
): error is FaultProofBatchCapacityError | CandidateBatchCapacityError {
  return error instanceof FaultProofBatchCapacityError || error instanceof CandidateBatchCapacityError;
}

/**
 * Constructs the complete post-fork Blob-DA submission artifact.
 *
 * Codec V3 bytes, zstd compression, execution-trace root, DA commitment,
 * output root, and submit calldata are all produced or validated by Rust. The
 * only L2 proof field read outside the Codec V3 builder is the EIP-1186 message
 * passer storage root, bound to the canonical terminal block.
 */
export class CandidateBatchV5Builder {
  private readonly codecBuilder: FaultProofBatchV3Builder;

  constructor(
    private readonly provider: JsonRpcProviderLike,
    private readonly native: NativeBatchHeaderV5,
    blockFetchConcurrency = 4,
    rawTxFetchConcurrency = 100,
  ) {
    this.requireNativeExports();
    this.codecBuilder = new FaultProofBatchV3Builder(
      provider,
      native,
      blockFetchConcurrency,
      rawTxFetchConcurrency,
    );
  }

  async build(context: CandidateBatchV5BuildContext): Promise<CandidateBatchV5Artifact> {
    requireHash(context.parentBatchHash, 'parentBatchHash');
    const codec = await this.codecBuilder.build(context);
    const terminalMetadata = context.blockMetadata.get(context.l2EndBlock);
    if (!terminalMetadata) throw new Error('Missing terminal L1-origin metadata');

    const compressionResult = this.native.compressZstd(codec.data);
    if (
      compressionResult.algorithm !== 'zstd'
      || compressionResult.rawSize !== codec.data.length
      || compressionResult.compressedSize !== compressionResult.data.length
      || compressionResult.data.length === 0
    ) {
      throw new Error('Rust returned an invalid zstd compression result');
    }
    const compression = {
      ...compressionResult,
      algorithm: 'zstd' as const,
    };
    const maximumCompressedBytes = MAX_BLOBS_PER_BATCH * MAX_DATA_BYTES_PER_BLOB;
    if (compression.data.length > maximumCompressedBytes) {
      throw new CandidateBatchCapacityError(
        'COMPRESSED_BYTES',
        compression.data.length,
        maximumCompressedBytes,
      );
    }
    const blob = buildBlobDAArtifact(compression.data);
    if (blob.blobVersionedHashes.length > MAX_BLOBS_PER_BATCH) {
      throw new CandidateBatchCapacityError(
        'BLOB_COUNT',
        compression.data.length,
        maximumCompressedBytes,
      );
    }
    if (blob.batchDataHash !== ethers.keccak256(compression.data).toLowerCase()) {
      throw new Error('Blob artifact data hash does not match compressed Codec V3 bytes');
    }

    const trace = this.native.buildExecutionTraceV1([
      codec.agreedPreStateRoot,
      ...codec.blockStateRoots,
    ]);
    if (trace.traceLength !== codec.blockStateRoots.length + 1) {
      throw new Error('Rust execution trace length does not cover the full block range');
    }
    const messagePasserStorageRoot = await this.getMessagePasserStorageRoot(
      context.l2MessagePasser,
      context.l2EndBlock,
      codec.summary.terminalBlockHash,
      codec.summary.terminalPostStateRoot,
      context.terminalMessagePasserProof,
    );

    const headerInput = {
      l2ChainId: context.l2ChainId.toString(),
      l1ChainId: context.l1ChainId.toString(),
      settlementContract: context.settlementContract,
      batchNumber: context.batchNumber.toString(),
      l2StartBlock: context.l2StartBlock.toString(),
      l2EndBlock: context.l2EndBlock.toString(),
      l1OriginNumber: codec.summary.l1OriginNumber,
      l1OriginHash: terminalMetadata.l1OriginHash,
      parentBatchHash: context.parentBatchHash,
      preStateRoot: codec.agreedPreStateRoot,
      postStateRoot: codec.summary.terminalPostStateRoot,
      l2EndBlockHash: codec.summary.terminalBlockHash,
      l2MessagePasserStorageRoot: messagePasserStorageRoot,
      transactionsRoot: codec.summary.transactionsRoot,
      transactionCount: String(codec.summary.transactionCount),
      withdrawalsRoot: codec.summary.withdrawalsRoot,
      withdrawalCount: String(codec.summary.withdrawalCount),
      forcedQueueStart: codec.summary.forcedQueueStart,
      forcedTransactionsConsumed: codec.summary.forcedQueueEnd,
      forcedTransactionsRoot: codec.summary.forcedTransactionsRoot,
      forcedTransactionCount: String(codec.summary.forcedTransactionCount),
      executionTraceRoot: trace.root,
      traceLength: String(trace.traceLength),
      configVersion: context.configVersion.toString(),
      configHash: context.configHash,
      codecVersion: '3',
      compressionVersion: '1',
    };
    const header = JSON.parse(this.native.buildBatchHeaderV5BlobJson(
      JSON.stringify(headerInput),
      codec.data,
      compression.data,
      blob.blobVersionedHashes,
    )) as CandidateBatchHeaderV5Result;

    assertCandidateHeaderMatchesArtifact(header, context, codec, compression, blob, trace, messagePasserStorageRoot);
    const decoded = JSON.parse(this.native.decodeBatchHeaderV5BlobCalldata(
      Buffer.from(ethers.getBytes(header.submitCalldata)),
    )) as CandidateBatchHeaderV5Result;
    if (decoded.headerHash !== header.headerHash || JSON.stringify(decoded.header) !== JSON.stringify(header.header)) {
      throw new Error('Rust Batch Header V5 calldata decode mismatch');
    }

    return {
      codec,
      compression,
      blob,
      trace: { ...trace, model: 'block-state-v1' },
      messagePasserStorageRoot,
      header,
    };
  }

  private async getMessagePasserStorageRoot(
    address: string,
    blockNumber: bigint,
    expectedBlockHash: string,
    expectedStateRoot: string,
    preview?: CandidateBatchV5BuildContext['terminalMessagePasserProof'],
  ): Promise<string> {
    // A JWT-authenticated Engine preview supplies the exact tentative state
    // commitment before canonicalization. Canonical rebuilds continue through
    // EIP-1186 below.
    if (preview) {
      if (
        preview.blockNumber !== blockNumber
        || preview.blockHash.toLowerCase() !== expectedBlockHash.toLowerCase()
        || preview.stateRoot.toLowerCase() !== expectedStateRoot.toLowerCase()
      ) {
        throw new Error('Tentative message passer proof is bound to the wrong Engine payload');
      }
      return requireHash(preview.storageRoot, 'messagePasser.previewStorageRoot');
    }
    const blockTag = toQuantity(blockNumber);
    const proof = await this.provider.send('eth_getProof', [address, [], blockTag]) as RpcProof;
    if (!proof || proof.address?.toLowerCase() !== address.toLowerCase()) {
      throw new Error('EIP-1186 proof returned the wrong message passer account');
    }
    const storageRoot = requireHash(proof.storageHash, 'messagePasser.storageHash');
    const terminal = await this.provider.send('eth_getBlockByNumber', [blockTag, false]) as RpcBlockIdentity;
    if (
      !terminal
      || BigInt(terminal.number) !== blockNumber
      || terminal.hash?.toLowerCase() !== expectedBlockHash.toLowerCase()
      || terminal.stateRoot?.toLowerCase() !== expectedStateRoot.toLowerCase()
    ) {
      throw new Error('Terminal L2 block changed while reading message passer proof');
    }
    return storageRoot;
  }

  private requireNativeExports(): void {
    const required = [
      'encodeFaultProofBatchV3Json',
      'assessFaultProofBatchV3CapacityJson',
      'validateFaultProofBatchV3',
      'decodeFaultProofBatchV3Summary',
      'compressZstd',
      'buildExecutionTraceV1',
      'buildBatchHeaderV5BlobJson',
      'decodeBatchHeaderV5BlobCalldata',
    ] as const;
    for (const name of required) {
      if (typeof this.native[name] !== 'function') {
        throw new Error(`Native TeQoin core does not export ${name}`);
      }
    }
  }
}

function assertCandidateHeaderMatchesArtifact(
  result: CandidateBatchHeaderV5Result,
  context: CandidateBatchV5BuildContext,
  codec: FaultProofBatchV3Artifact,
  compression: CandidateBatchV5Artifact['compression'],
  blob: BlobDAArtifact,
  trace: { root: string; traceLength: number },
  messagePasserStorageRoot: string,
): void {
  const expected: Partial<CandidateBatchHeaderV5> = {
    l2ChainId: context.l2ChainId.toString(),
    l1ChainId: context.l1ChainId.toString(),
    settlementContract: ethers.getAddress(context.settlementContract).toLowerCase(),
    batchNumber: context.batchNumber.toString(),
    l2StartBlock: context.l2StartBlock.toString(),
    l2EndBlock: context.l2EndBlock.toString(),
    l1OriginNumber: codec.summary.l1OriginNumber,
    l1OriginHash: context.blockMetadata.get(context.l2EndBlock)!.l1OriginHash.toLowerCase(),
    parentBatchHash: context.parentBatchHash.toLowerCase(),
    preStateRoot: codec.agreedPreStateRoot.toLowerCase(),
    postStateRoot: codec.summary.terminalPostStateRoot.toLowerCase(),
    l2EndBlockHash: codec.summary.terminalBlockHash.toLowerCase(),
    l2MessagePasserStorageRoot: messagePasserStorageRoot.toLowerCase(),
    transactionsRoot: codec.summary.transactionsRoot.toLowerCase(),
    transactionCount: String(codec.summary.transactionCount),
    withdrawalsRoot: codec.summary.withdrawalsRoot.toLowerCase(),
    withdrawalCount: String(codec.summary.withdrawalCount),
    forcedQueueStart: codec.summary.forcedQueueStart,
    forcedTransactionsConsumed: codec.summary.forcedQueueEnd,
    forcedTransactionsRoot: codec.summary.forcedTransactionsRoot.toLowerCase(),
    forcedTransactionCount: String(codec.summary.forcedTransactionCount),
    executionTraceRoot: trace.root.toLowerCase(),
    traceLength: String(trace.traceLength),
    configVersion: context.configVersion.toString(),
    configHash: context.configHash.toLowerCase(),
    codecVersion: '3',
    compressionVersion: '1',
    daMode: '2',
    compressedDataHash: ethers.keccak256(compression.data).toLowerCase(),
    uncompressedDataHash: ethers.keccak256(codec.data).toLowerCase(),
    compressedByteSize: String(compression.data.length),
    uncompressedByteSize: String(codec.data.length),
    daBlobCount: String(blob.blobVersionedHashes.length),
  };
  for (const [name, value] of Object.entries(expected)) {
    const actual = result.header[name as keyof CandidateBatchHeaderV5];
    if (actual?.toLowerCase() !== String(value).toLowerCase()) {
      throw new Error(`Batch Header V5 ${name} mismatch expected=${value} actual=${actual}`);
    }
  }
  if (result.blobVersionedHashes.join(',').toLowerCase() !== blob.blobVersionedHashes.join(',').toLowerCase()) {
    throw new Error('Batch Header V5 blob versioned hash ordering mismatch');
  }
  requireHash(result.headerHash, 'headerHash');
  requireHash(result.outputRoot, 'outputRoot');
  if (ethers.keccak256(compression.data).toLowerCase() !== blob.batchDataHash.toLowerCase()) {
    throw new Error('Blob sidecars are not bound to the compressed Batch Header V5 payload');
  }
}

export function toBlockMetadataMap(
  records: readonly IncludedOriginBlock[],
): Map<bigint, BlockDerivationMetadataV1> {
  return new Map(records.map((record) => [record.l2BlockNumber, {
    l1OriginNumber: record.l1OriginNumber,
    l1OriginHash: record.l1OriginHash,
    deposits: record.deposits.map((deposit) => ({
      l2TransactionIndex: decimalNumber(deposit.transactionIndex, 'deposit.transactionIndex'),
      gasLimit: BigInt(deposit.gasLimit),
      source: sourceInput(deposit.source),
      message: {
        sourceChainId: BigInt(deposit.sourceChainId),
        destinationChainId: BigInt(deposit.destinationChainId),
        l1Bridge: deposit.l1Bridge,
        l2Bridge: deposit.l2Bridge,
        nonce: BigInt(deposit.nonce),
        l1Token: deposit.l1Token,
        l2Token: deposit.l2Token,
        from: deposit.from,
        to: deposit.to,
        amount: BigInt(deposit.amount),
      },
      depositId: deposit.depositId,
      sourceHash: deposit.sourceHash,
    })),
    forcedCalls: record.forcedCalls.map((forced) => {
      if (!forced.result) {
        throw new Error(`Included forced call ${forced.queueIndex} has no execution result`);
      }
      return {
        l2TransactionIndex: decimalNumber(forced.transactionIndex, 'forced.transactionIndex'),
        source: sourceInput(forced.source),
        queueIndex: BigInt(forced.queueIndex),
        enqueuer: forced.enqueuer,
        target: forced.target,
        gasLimit: BigInt(forced.gasLimit),
        data: forced.data,
        callHash: forced.callHash,
        sourceHash: forced.sourceHash,
        result: {
          success: forced.result.success,
          gasUsed: BigInt(forced.result.gasUsed),
          returnDataHash: forced.result.returnDataHash,
        },
      };
    }),
  }]));
}

export function toPreparedBlockMetadata(
  prepared: PreparedOriginBlock,
  forcedExecutionResults: readonly {
    transactionHash: string;
    success: boolean;
    gasUsed: string;
    returnDataHash: string;
  }[],
): BlockDerivationMetadataV1 {
  const results = new Map<string, {
    success: boolean;
    gasUsed: bigint;
    returnDataHash: string;
  }>();
  for (const result of forcedExecutionResults) {
    const transactionHash = requireHash(result.transactionHash, 'forced.preview.transactionHash');
    if (results.has(transactionHash)) {
      throw new Error(`Duplicate tentative forced execution result ${transactionHash}`);
    }
    results.set(transactionHash, {
      success: Boolean(result.success),
      gasUsed: canonicalDecimalBigInt(result.gasUsed, 'forced.preview.gasUsed'),
      returnDataHash: requireBytes32(result.returnDataHash, 'forced.preview.returnDataHash'),
    });
  }
  if (results.size !== prepared.forcedCalls.length) {
    throw new Error(
      `Tentative forced-result count mismatch expected=${prepared.forcedCalls.length} actual=${results.size}`,
    );
  }

  const forcedCalls = prepared.forcedCalls.map((forced, index) => {
    const transactionHash = prepared.transactionHashes[prepared.deposits.length + index];
    const result = results.get(transactionHash?.toLowerCase());
    if (!result) throw new Error(`Missing tentative forced execution result for ${transactionHash}`);
    return {
      l2TransactionIndex: decimalNumber(forced.transactionIndex, 'forced.transactionIndex'),
      source: sourceInput(forced.source),
      queueIndex: BigInt(forced.queueIndex),
      enqueuer: forced.enqueuer,
      target: forced.target,
      gasLimit: BigInt(forced.gasLimit),
      data: forced.data,
      callHash: forced.callHash,
      sourceHash: forced.sourceHash,
      result,
    };
  });
  return {
    l1OriginNumber: prepared.l1OriginNumber,
    l1OriginHash: prepared.l1OriginHash,
    deposits: prepared.deposits.map((deposit) => ({
      l2TransactionIndex: decimalNumber(deposit.transactionIndex, 'deposit.transactionIndex'),
      gasLimit: BigInt(deposit.gasLimit),
      source: sourceInput(deposit.source),
      message: {
        sourceChainId: BigInt(deposit.sourceChainId),
        destinationChainId: BigInt(deposit.destinationChainId),
        l1Bridge: deposit.l1Bridge,
        l2Bridge: deposit.l2Bridge,
        nonce: BigInt(deposit.nonce),
        l1Token: deposit.l1Token,
        l2Token: deposit.l2Token,
        from: deposit.from,
        to: deposit.to,
        amount: BigInt(deposit.amount),
      },
      depositId: deposit.depositId,
      sourceHash: deposit.sourceHash,
    })),
    forcedCalls,
  };
}

function sourceInput(source: L1SourcePositionJson) {
  return {
    blockNumber: BigInt(source.blockNumber),
    transactionIndex: decimalNumber(source.transactionIndex, 'source.transactionIndex'),
    logIndex: decimalNumber(source.logIndex, 'source.logIndex'),
    blockHash: source.blockHash,
    transactionHash: source.transactionHash,
  };
}

function decimalNumber(value: string, field: string): number {
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) throw new Error(`${field} is not a canonical decimal`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`${field} exceeds JavaScript safe integer range`);
  return parsed;
}

function canonicalDecimalBigInt(value: string, field: string): bigint {
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) throw new Error(`${field} is not a canonical decimal`);
  return BigInt(value);
}

function requireHash(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ethers.isHexString(value, 32) || value === ethers.ZeroHash) {
    throw new Error(`${field} must be a non-zero bytes32`);
  }
  return value.toLowerCase();
}

function requireBytes32(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ethers.isHexString(value, 32)) {
    throw new Error(`${field} must be bytes32`);
  }
  return value.toLowerCase();
}

function toQuantity(value: bigint): string {
  if (value < 0n) throw new Error('JSON-RPC quantity cannot be negative');
  return `0x${value.toString(16)}`;
}
