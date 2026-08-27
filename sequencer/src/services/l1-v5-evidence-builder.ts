import { ethers } from 'ethers';
import { commitmentToVersionedHash, type Hex } from 'viem';
import type { CheckpointL1SourcePosition } from './testnet-hardfork-checkpoint';

export const L1_BLOB_EVIDENCE_SCHEMA = 'teqoin.l1BlobEvidence.v1' as const;

export interface L1V5EvidenceContext {
  l1ChainId: bigint;
  l2ChainId: bigint;
  settlementContract: string;
  l2Bridge: string;
  previousBatchHash: string;
  previousDepositSource: CheckpointL1SourcePosition | null;
  eventScanStart: bigint;
  originMaxTransactionsPerBlock: number;
  originMaxGasPerBlock: bigint;
}

export interface L1BlobEvidenceV1 {
  schema: typeof L1_BLOB_EVIDENCE_SCHEMA;
  context: {
    l1ChainId: string;
    l2ChainId: string;
    settlementContract: string;
    l2Bridge: string;
    previousBatchHash: string;
    previousDepositSource: CheckpointL1SourcePosition | null;
    eventScanStart: string;
    originMaxTransactionsPerBlock: string;
    originMaxGasPerBlock: string;
  };
  expectedFirstParent: string;
  finalizedAnchor: string;
  headers: Array<{ hash: string; raw: string }>;
  bodies: Array<{
    blockNumber: string;
    blockHash: string;
    transactions: string[];
    receipts: string[];
  }>;
  batchTransactionHash: string;
  sidecars: Array<{ blob: string; commitment: string; proof: string }>;
}

interface RpcBlock {
  number: string;
  hash: string;
  parentHash: string;
  sha3Uncles: string;
  miner: string;
  stateRoot: string;
  transactionsRoot: string;
  receiptsRoot: string;
  logsBloom: string;
  difficulty: string;
  gasLimit: string;
  gasUsed: string;
  timestamp: string;
  extraData: string;
  mixHash: string;
  nonce: string;
  baseFeePerGas?: string | null;
  withdrawalsRoot?: string | null;
  blobGasUsed?: string | null;
  excessBlobGas?: string | null;
  parentBeaconBlockRoot?: string | null;
  requestsHash?: string | null;
  transactions: string[];
}

interface RpcTransaction {
  hash: string;
  blockHash: string;
  blockNumber: string;
  transactionIndex: string;
  type: string;
  blobVersionedHashes?: string[];
}

interface RpcLog {
  address: string;
  topics: string[];
  data: string;
}

interface RpcReceipt {
  transactionHash: string;
  blockHash: string;
  blockNumber: string;
  transactionIndex: string;
  type: string;
  root?: string | null;
  status?: string | null;
  cumulativeGasUsed: string;
  logsBloom: string;
  logs: RpcLog[];
}

export interface BeaconFinalizedExecution {
  blockNumber: bigint;
  blockHash: string;
}

export interface L1V5EvidenceBuildInput {
  provider: ethers.JsonRpcProvider;
  beaconUrl: string;
  batchTransactionHash: string;
  context: L1V5EvidenceContext;
  maximumBlocks?: number;
  fetchConcurrency?: number;
}

/**
 * Fetches a self-contained L1 evidence bundle without reading sequencer DB
 * artifacts. The Rust verifier authenticates every encoded execution header,
 * recomputes complete transaction/receipt trie roots, verifies KZG sidecars,
 * decompresses Codec V3, and derives settlement events from those receipts.
 */
export async function buildL1V5Evidence(input: L1V5EvidenceBuildInput): Promise<L1BlobEvidenceV1> {
  validateContext(input.context);
  const txHash = requireHash(input.batchTransactionHash, 'batchTransactionHash');
  const maximumBlocks = input.maximumBlocks ?? 2048;
  const concurrency = input.fetchConcurrency ?? 4;
  if (!Number.isSafeInteger(maximumBlocks) || maximumBlocks < 1 || maximumBlocks > 8192) {
    throw new Error('L1 V5 evidence maximumBlocks must be 1-8192');
  }
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw new Error('L1 V5 evidence fetchConcurrency must be 1-16');
  }

  const [network, batchTransaction, batchReceipt, finalized] = await Promise.all([
    input.provider.getNetwork(),
    input.provider.send('eth_getTransactionByHash', [txHash]) as Promise<RpcTransaction | null>,
    input.provider.send('eth_getTransactionReceipt', [txHash]) as Promise<RpcReceipt | null>,
    getBeaconFinalizedExecution(input.beaconUrl),
  ]);
  if (network.chainId !== input.context.l1ChainId) throw new Error('L1 evidence RPC chain mismatch');
  if (!batchTransaction || !batchReceipt) throw new Error(`Missing batch transaction or receipt ${txHash}`);
  if (parseQuantity(batchTransaction.type, 'batchTransaction.type') !== 3n) {
    throw new Error('Header V5 Blob verification requires a type-3 transaction');
  }
  if (parseQuantity(batchReceipt.status || '0x0', 'batchReceipt.status') !== 1n) {
    throw new Error('Batch Blob transaction did not execute successfully');
  }
  if (
    batchTransaction.blockHash.toLowerCase() !== batchReceipt.blockHash.toLowerCase()
    || batchTransaction.blockNumber !== batchReceipt.blockNumber
  ) throw new Error('Batch transaction/receipt block identity mismatch');

  const batchBlockNumber = parseQuantity(batchReceipt.blockNumber, 'batchReceipt.blockNumber');
  if (batchBlockNumber > finalized.blockNumber) throw new Error('Batch transaction is not Beacon-finalized');
  if (input.context.eventScanStart > batchBlockNumber) {
    throw new Error('Event scan starts after the batch transaction block');
  }
  const count = finalized.blockNumber - input.context.eventScanStart + 1n;
  if (count > BigInt(maximumBlocks)) {
    throw new Error(`L1 verification range ${count} exceeds configured maximum ${maximumBlocks}`);
  }

  const numbers = inclusiveRange(input.context.eventScanStart, finalized.blockNumber);
  const encodedBlocks = await mapWithConcurrency(numbers, concurrency, async (number) => {
    const block = await fetchBlock(input.provider, number);
    const rawHeader = encodeExecutionHeader(block);
    const actualHeaderHash = ethers.keccak256(rawHeader).toLowerCase();
    if (actualHeaderHash !== block.hash.toLowerCase()) {
      throw new Error(`Execution header encoding mismatch at L1 block ${number}`);
    }
    const [transactions, receipts] = await Promise.all([
      fetchRawTransactions(input.provider, block.transactions, concurrency * 4),
      fetchRawReceipts(input.provider, block, concurrency * 4),
    ]);
    return {
      block,
      header: { hash: block.hash.toLowerCase(), raw: rawHeader.toLowerCase() },
      body: {
        blockNumber: number.toString(),
        blockHash: block.hash.toLowerCase(),
        transactions,
        receipts,
      },
    };
  });
  for (let index = 1; index < encodedBlocks.length; index += 1) {
    if (encodedBlocks[index].block.parentHash.toLowerCase() !== encodedBlocks[index - 1].block.hash.toLowerCase()) {
      throw new Error(`Non-contiguous L1 evidence at block ${encodedBlocks[index].block.number}`);
    }
  }
  const finalBlock = encodedBlocks[encodedBlocks.length - 1].block;
  if (finalBlock.hash.toLowerCase() !== finalized.blockHash) {
    throw new Error('Execution RPC finalized block does not match Beacon finalized execution payload');
  }

  const versionedHashes = (batchTransaction.blobVersionedHashes || []).map((hash) =>
    requireVersionedHash(hash, 'batchTransaction.blobVersionedHash'));
  if (versionedHashes.length < 1 || versionedHashes.length > 6) {
    throw new Error('Batch transaction must contain 1-6 blob versioned hashes');
  }
  const batchBlock = encodedBlocks.find((entry) => BigInt(entry.block.number) === batchBlockNumber)?.block;
  if (!batchBlock) throw new Error('Batch transaction block is outside fetched evidence');
  const sidecars = await fetchOrderedSidecars(
    input.beaconUrl,
    parseQuantity(batchBlock.timestamp, 'batchBlock.timestamp'),
    versionedHashes,
  );

  return {
    schema: L1_BLOB_EVIDENCE_SCHEMA,
    context: {
      l1ChainId: input.context.l1ChainId.toString(),
      l2ChainId: input.context.l2ChainId.toString(),
      settlementContract: ethers.getAddress(input.context.settlementContract),
      l2Bridge: ethers.getAddress(input.context.l2Bridge),
      previousBatchHash: requireHash(input.context.previousBatchHash, 'previousBatchHash'),
      previousDepositSource: input.context.previousDepositSource,
      eventScanStart: input.context.eventScanStart.toString(),
      originMaxTransactionsPerBlock: input.context.originMaxTransactionsPerBlock.toString(),
      originMaxGasPerBlock: input.context.originMaxGasPerBlock.toString(),
    },
    expectedFirstParent: encodedBlocks[0].block.parentHash.toLowerCase(),
    finalizedAnchor: finalized.blockHash,
    headers: encodedBlocks.map((entry) => entry.header),
    bodies: encodedBlocks.map((entry) => entry.body),
    batchTransactionHash: txHash,
    sidecars,
  };
}

export function encodeExecutionHeader(block: RpcBlock): string {
  const fields: ethers.RlpStructuredData = [
    fixedHex(block.parentHash, 32, 'parentHash'),
    fixedHex(block.sha3Uncles, 32, 'sha3Uncles'),
    fixedHex(block.miner, 20, 'miner'),
    fixedHex(block.stateRoot, 32, 'stateRoot'),
    fixedHex(block.transactionsRoot, 32, 'transactionsRoot'),
    fixedHex(block.receiptsRoot, 32, 'receiptsRoot'),
    fixedHex(block.logsBloom, 256, 'logsBloom'),
    rlpQuantity(block.difficulty, 'difficulty'),
    rlpQuantity(block.number, 'number'),
    rlpQuantity(block.gasLimit, 'gasLimit'),
    rlpQuantity(block.gasUsed, 'gasUsed'),
    rlpQuantity(block.timestamp, 'timestamp'),
    hexBytes(block.extraData, 'extraData'),
    fixedHex(block.mixHash, 32, 'mixHash'),
    fixedHex(block.nonce, 8, 'nonce'),
  ];
  const optional: Array<[keyof RpcBlock, number | null, 'quantity' | 'fixed']> = [
    ['baseFeePerGas', null, 'quantity'],
    ['withdrawalsRoot', 32, 'fixed'],
    ['blobGasUsed', null, 'quantity'],
    ['excessBlobGas', null, 'quantity'],
    ['parentBeaconBlockRoot', 32, 'fixed'],
    ['requestsHash', 32, 'fixed'],
  ];
  let optionalEnded = false;
  for (const [key, size, kind] of optional) {
    const value = block[key];
    if (value === undefined || value === null) {
      optionalEnded = true;
      continue;
    }
    if (optionalEnded) throw new Error(`Execution header contains ${key} after a missing fork field`);
    if (typeof value !== 'string') throw new Error(`Invalid execution header ${key}`);
    fields.push(kind === 'quantity'
      ? rlpQuantity(value, String(key))
      : fixedHex(value, size!, String(key)));
  }
  return ethers.encodeRlp(fields);
}

export function encodeRawReceipt(receipt: RpcReceipt): string {
  const first = receipt.root
    ? fixedHex(receipt.root, 32, 'receipt.root')
    : rlpQuantity(receipt.status || '', 'receipt.status');
  const logs: ethers.RlpStructuredData[] = receipt.logs.map((log) => [
    fixedHex(log.address, 20, 'receipt.log.address'),
    log.topics.map((topic) => fixedHex(topic, 32, 'receipt.log.topic')),
    hexBytes(log.data, 'receipt.log.data'),
  ]);
  const payload = ethers.encodeRlp([
    first,
    rlpQuantity(receipt.cumulativeGasUsed, 'receipt.cumulativeGasUsed'),
    fixedHex(receipt.logsBloom, 256, 'receipt.logsBloom'),
    logs,
  ]);
  const type = parseQuantity(receipt.type || '0x0', 'receipt.type');
  if (type === 0n) return payload.toLowerCase();
  if (type > 0x7fn) throw new Error(`Unsupported typed receipt ${type}`);
  return ethers.hexlify(ethers.concat([Uint8Array.from([Number(type)]), payload])).toLowerCase();
}

async function fetchBlock(provider: ethers.JsonRpcProvider, number: bigint): Promise<RpcBlock> {
  const block = await provider.send('eth_getBlockByNumber', [toQuantity(number), false]) as RpcBlock | null;
  if (!block || parseQuantity(block.number, 'block.number') !== number || !Array.isArray(block.transactions)) {
    throw new Error(`Missing canonical L1 block ${number}`);
  }
  return block;
}

async function fetchRawTransactions(
  provider: ethers.JsonRpcProvider,
  hashes: string[],
  concurrency: number,
): Promise<string[]> {
  return mapWithConcurrency(hashes, concurrency, async (hash) => {
    const expected = requireHash(hash, 'transactionHash');
    let raw: string | null = null;
    try {
      raw = await provider.send('eth_getRawTransactionByHash', [expected]) as string | null;
    } catch {
      raw = null;
    }
    if (raw) {
      try {
        return normalizeRawTransactionForTrie(raw, expected);
      } catch {
        raw = null;
      }
    }
    if (!raw) {
      // Some public RPCs omit getRawTransaction. Ethers reconstructs the exact
      // signed EIP-2718 envelope and the hash check below fails closed if any
      // field is unavailable or normalized incorrectly.
      const transaction = await provider.getTransaction(expected);
      raw = transaction ? ethers.Transaction.from(transaction as any).serialized : null;
    }
    if (!raw) {
      throw new Error(`Cannot reconstruct canonical raw transaction ${expected}`);
    }
    return normalizeRawTransactionForTrie(raw, expected);
  });
}

/**
 * Execution block bodies commit the canonical EIP-2718 type-3 payload, not the
 * gossip-only EIP-4844 wrapper that carries blobs, commitments, and proofs.
 * RPC implementations may return either form from eth_getRawTransactionByHash.
 */
export function normalizeRawTransactionForTrie(raw: string, expectedHash: string): string {
  const expected = requireHash(expectedHash, 'transactionHash');
  if (!ethers.isHexString(raw)) throw new Error('Raw transaction is not hex');
  const normalized = raw.toLowerCase();
  if (ethers.keccak256(normalized).toLowerCase() === expected) return normalized;

  try {
    const parsed = ethers.Transaction.from(normalized);
    if (parsed.type !== 3 || parsed.blobs === null) {
      throw new Error('Hash mismatch is not an EIP-4844 network wrapper');
    }
    parsed.blobs = null;
    const canonical = parsed.serialized.toLowerCase();
    if (ethers.keccak256(canonical).toLowerCase() !== expected) {
      throw new Error('Canonical type-3 payload hash mismatch');
    }
    return canonical;
  } catch (error) {
    throw new Error(`Cannot normalize canonical transaction ${expected}: ${errorMessage(error)}`);
  }
}

async function fetchRawReceipts(
  provider: ethers.JsonRpcProvider,
  block: RpcBlock,
  concurrency: number,
): Promise<string[]> {
  try {
    const raw = await provider.send('debug_getRawReceipts', [block.hash]) as string[];
    if (Array.isArray(raw) && raw.length === block.transactions.length && raw.every(ethers.isHexString)) {
      return raw.map((value) => value.toLowerCase());
    }
  } catch {
    // Public endpoints commonly disable debug. Canonical receipt envelopes are
    // reconstructed below and authenticated by Rust against receiptsRoot.
  }
  let receipts: RpcReceipt[] | null = null;
  try {
    receipts = await provider.send('eth_getBlockReceipts', [block.hash]) as RpcReceipt[];
  } catch {
    receipts = null;
  }
  if (!Array.isArray(receipts) || receipts.length !== block.transactions.length) {
    receipts = await mapWithConcurrency(block.transactions, concurrency, async (hash) => {
      const receipt = await provider.send('eth_getTransactionReceipt', [hash]) as RpcReceipt | null;
      if (!receipt) throw new Error(`Missing L1 receipt ${hash}`);
      return receipt;
    });
  }
  receipts.sort((left, right) =>
    Number(parseQuantity(left.transactionIndex, 'receipt.transactionIndex')
      - parseQuantity(right.transactionIndex, 'receipt.transactionIndex')));
  return receipts.map((receipt, index) => {
    if (
      receipt.transactionHash.toLowerCase() !== block.transactions[index].toLowerCase()
      || receipt.blockHash.toLowerCase() !== block.hash.toLowerCase()
      || parseQuantity(receipt.blockNumber, 'receipt.blockNumber') !== parseQuantity(block.number, 'block.number')
    ) throw new Error(`Receipt ordering/identity mismatch in L1 block ${block.number}`);
    return encodeRawReceipt(receipt);
  });
}

export async function getBeaconFinalizedExecution(beaconUrl: string): Promise<BeaconFinalizedExecution> {
  const json = await fetchJson(`${trimUrl(beaconUrl)}/eth/v2/beacon/blocks/finalized`);
  const payload = json?.data?.message?.body?.execution_payload;
  if (!payload?.block_number || !payload?.block_hash) {
    throw new Error('Beacon finalized block has no execution payload');
  }
  return {
    blockNumber: BigInt(payload.block_number),
    blockHash: requireHash(payload.block_hash, 'beacon.finalized.blockHash'),
  };
}

async function fetchOrderedSidecars(
  beaconUrl: string,
  executionTimestamp: bigint,
  versionedHashes: string[],
): Promise<Array<{ blob: string; commitment: string; proof: string }>> {
  const genesis = await fetchJson(`${trimUrl(beaconUrl)}/eth/v1/beacon/genesis`);
  const genesisTime = BigInt(genesis?.data?.genesis_time || '0');
  if (genesisTime === 0n || executionTimestamp < genesisTime) throw new Error('Invalid Beacon genesis time');
  const secondsPerSlot = BigInt(process.env.L1_SECONDS_PER_SLOT || '12');
  if (secondsPerSlot < 1n) throw new Error('Invalid L1_SECONDS_PER_SLOT');
  const expectedSlot = (executionTimestamp - genesisTime) / secondsPerSlot;

  for (const delta of [0n, -1n, 1n, -2n, 2n]) {
    const slot = expectedSlot + delta;
    if (slot < 0n) continue;
    let data: any[];
    try {
      const json = await fetchJson(`${trimUrl(beaconUrl)}/eth/v1/beacon/blob_sidecars/${slot}`);
      data = Array.isArray(json?.data) ? json.data : [];
    } catch {
      continue;
    }
    const indexed = new Map<string, any>();
    for (const sidecar of data) {
      const commitment = fixedHex(sidecar.kzg_commitment, 48, 'sidecar.kzg_commitment') as Hex;
      const hash = commitmentToVersionedHash({ commitment, to: 'hex' }).toLowerCase();
      if (indexed.has(hash)) throw new Error(`Duplicate Beacon sidecar commitment ${hash}`);
      indexed.set(hash, sidecar);
    }
    if (!versionedHashes.every((hash) => indexed.has(hash))) continue;
    return versionedHashes.map((hash) => {
      const sidecar = indexed.get(hash);
      return {
        blob: fixedHex(sidecar.blob, 131_072, 'sidecar.blob'),
        commitment: fixedHex(sidecar.kzg_commitment, 48, 'sidecar.kzg_commitment'),
        proof: fixedHex(sidecar.kzg_proof, 48, 'sidecar.kzg_proof'),
      };
    });
  }
  throw new Error(`Beacon sidecars missing for ${versionedHashes.length} transaction blobs`);
}

async function fetchJson(url: string): Promise<any> {
  const response = await fetch(url, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
  return response.json();
}

function validateContext(context: L1V5EvidenceContext): void {
  if (context.l1ChainId <= 0n || context.l2ChainId <= 0n || context.eventScanStart <= 0n) {
    throw new Error('Invalid L1 V5 evidence chain/range context');
  }
  if (
    !Number.isSafeInteger(context.originMaxTransactionsPerBlock)
    || context.originMaxTransactionsPerBlock < 1
    || context.originMaxTransactionsPerBlock > 10_000
    || context.originMaxGasPerBlock < 21_000n
    || context.originMaxGasPerBlock > 100_000_000n
  ) throw new Error('Invalid L1-origin selection bounds');
  if (!ethers.isAddress(context.settlementContract) || context.settlementContract === ethers.ZeroAddress) {
    throw new Error('Invalid L1 V5 settlement address');
  }
  if (!ethers.isAddress(context.l2Bridge) || context.l2Bridge === ethers.ZeroAddress) {
    throw new Error('Invalid L1 V5 L2 bridge address');
  }
  requireHash(context.previousBatchHash, 'previousBatchHash');
}

function fixedHex(value: unknown, bytes: number, field: string): string {
  if (typeof value !== 'string' || !ethers.isHexString(value, bytes)) {
    throw new Error(`${field} must be ${bytes} bytes`);
  }
  return value.toLowerCase();
}

function hexBytes(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ethers.isHexString(value)) throw new Error(`${field} must be hex bytes`);
  return value.toLowerCase();
}

function rlpQuantity(value: string, field: string): string {
  const parsed = parseQuantity(value, field);
  return parsed === 0n ? '0x' : ethers.toBeHex(parsed);
}

function parseQuantity(value: unknown, field: string): bigint {
  if (typeof value !== 'string' || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value)) {
    throw new Error(`${field} is not a canonical JSON-RPC quantity`);
  }
  return BigInt(value);
}

function requireHash(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ethers.isHexString(value, 32) || value === ethers.ZeroHash) {
    throw new Error(`${field} must be a non-zero bytes32`);
  }
  return value.toLowerCase();
}

function requireVersionedHash(value: unknown, field: string): string {
  const hash = requireHash(value, field);
  if (!hash.startsWith('0x01')) throw new Error(`${field} is not a version-1 Blob hash`);
  return hash;
}

function inclusiveRange(start: bigint, end: bigint): bigint[] {
  const result: bigint[] = [];
  for (let value = start; value <= end; value += 1n) result.push(value);
  return result;
}

async function mapWithConcurrency<T, R>(
  input: readonly T[],
  concurrency: number,
  mapper: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const result = new Array<R>(input.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, input.length) }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= input.length) return;
      result[index] = await mapper(input[index], index);
    }
  });
  await Promise.all(workers);
  return result;
}

function toQuantity(value: bigint): string {
  if (value < 0n) throw new Error('Negative JSON-RPC quantity');
  return `0x${value.toString(16)}`;
}

function trimUrl(value: string): string {
  const trimmed = value.trim().replace(/\/$/, '');
  if (!/^https?:\/\//.test(trimmed)) throw new Error('L1_BEACON_API_URL must be HTTP(S)');
  return trimmed;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
