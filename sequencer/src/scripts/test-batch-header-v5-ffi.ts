import assert from 'assert';
import { ethers } from 'ethers';

interface NativeHeaderV5 {
  buildExecutionTraceV1(stateHashes: string[]): { root: string; traceLength: number };
  buildBatchHeaderV5BlobJson(
    headerJson: string,
    uncompressedData: Buffer,
    compressedData: Buffer,
    blobVersionedHashes: string[],
  ): string;
  decodeBatchHeaderV5BlobCalldata(calldata: Buffer): string;
}

interface HeaderV5Result {
  header: Record<string, string>;
  headerHash: string;
  outputRoot: string;
  submitCalldata: string;
  blobVersionedHashes: string[];
}

const nativePath = process.env.TEQOIN_CORE_NATIVE_PATH || '/data/TeQoin/teqoin-core';
const native = require(nativePath) as NativeHeaderV5;
const abi = ethers.AbiCoder.defaultAbiCoder();
const headerTypes = [
  'uint256', 'uint256', 'address', 'uint256', 'uint256', 'uint256', 'uint256',
  'bytes32', 'bytes32', 'bytes32', 'bytes32', 'bytes32', 'bytes32', 'bytes32',
  'uint256', 'bytes32', 'uint256', 'uint256', 'uint256', 'bytes32', 'uint256',
  'bytes32', 'uint256', 'uint256', 'bytes32', 'uint256', 'uint256', 'uint256',
  'bytes32', 'bytes32', 'bytes32', 'uint256', 'uint256', 'uint256',
] as const;
const headerNames = [
  'l2ChainId', 'l1ChainId', 'settlementContract', 'batchNumber', 'l2StartBlock',
  'l2EndBlock', 'l1OriginNumber', 'l1OriginHash', 'parentBatchHash', 'preStateRoot',
  'postStateRoot', 'l2EndBlockHash', 'l2MessagePasserStorageRoot', 'transactionsRoot',
  'transactionCount', 'withdrawalsRoot', 'withdrawalCount', 'forcedQueueStart',
  'forcedTransactionsConsumed', 'forcedTransactionsRoot', 'forcedTransactionCount',
  'executionTraceRoot', 'traceLength', 'configVersion', 'configHash', 'codecVersion',
  'compressionVersion', 'daMode', 'daCommitment', 'compressedDataHash',
  'uncompressedDataHash', 'compressedByteSize', 'uncompressedByteSize', 'daBlobCount',
] as const;

function hash(label: string): string {
  return ethers.keccak256(ethers.toUtf8Bytes(label));
}

function u64(value: number): string {
  return ethers.zeroPadValue(ethers.toBeHex(value), 8);
}

function independentTraceRoot(states: string[]): string {
  let layer = states.map((state, index) => ethers.keccak256(ethers.concat([
    ethers.toUtf8Bytes('TEQOIN_TRACE_LEAF_V1'),
    u64(index),
    state,
  ])));
  const width = 2 ** Math.ceil(Math.log2(layer.length));
  while (layer.length < width) layer.push(ethers.ZeroHash);
  while (layer.length > 1) {
    const next: string[] = [];
    for (let index = 0; index < layer.length; index += 2) {
      next.push(ethers.keccak256(ethers.concat([
        ethers.toUtf8Bytes('TEQOIN_TRACE_NODE_V1'),
        layer[index],
        layer[index + 1],
      ])));
    }
    layer = next;
  }
  return ethers.keccak256(ethers.concat([
    ethers.toUtf8Bytes('TEQOIN_TRACE_ROOT_V1'),
    u64(states.length),
    layer[0],
  ]));
}

function headerValues(header: Record<string, string>): string[] {
  return headerNames.map((name) => header[name]);
}

async function main(): Promise<void> {
  const states = [hash('pre-state'), hash('block-1-state'), hash('block-2-state')];
  const trace = native.buildExecutionTraceV1(states);
  assert.equal(trace.traceLength, states.length);
  assert.equal(trace.root, independentTraceRoot(states));

  const raw = Buffer.from('canonical-codec-v3-artifact');
  const compressed = Buffer.from('canonical-zstd-artifact');
  const blobHashes = [`0x01${hash('blob-0').slice(4)}`, `0x01${hash('blob-1').slice(4)}`];
  const input = {
    l2ChainId: '420377',
    l1ChainId: '11155111',
    settlementContract: '0x0000000000000000000000000000000000b41d6e',
    batchNumber: '1',
    l2StartBlock: '1',
    l2EndBlock: '2',
    l1OriginNumber: '7000000',
    l1OriginHash: hash('l1-origin'),
    parentBatchHash: hash('parent-batch'),
    preStateRoot: states[0],
    postStateRoot: states[2],
    l2EndBlockHash: hash('terminal-block'),
    l2MessagePasserStorageRoot: hash('message-passer'),
    transactionsRoot: hash('transactions'),
    transactionCount: '3',
    withdrawalsRoot: ethers.ZeroHash,
    withdrawalCount: '0',
    forcedQueueStart: '7',
    forcedTransactionsConsumed: '7',
    forcedTransactionsRoot: ethers.ZeroHash,
    forcedTransactionCount: '0',
    executionTraceRoot: trace.root,
    traceLength: String(trace.traceLength),
    configVersion: '1',
    configHash: hash('config'),
    codecVersion: '3',
    compressionVersion: '1',
  };
  const result = JSON.parse(native.buildBatchHeaderV5BlobJson(
    JSON.stringify(input), raw, compressed, blobHashes,
  )) as HeaderV5Result;

  const blobDomain = ethers.id('TEQOIN_BLOB_SET_V1');
  const expectedBlobCommitment = ethers.keccak256(abi.encode(
    ['bytes32', 'uint256', 'bytes32[]'], [blobDomain, blobHashes.length, blobHashes],
  ));
  assert.equal(result.header.daCommitment, expectedBlobCommitment);
  assert.equal(result.header.compressedDataHash, ethers.keccak256(compressed));
  assert.equal(result.header.uncompressedDataHash, ethers.keccak256(raw));
  assert.equal(result.header.daMode, '2');
  assert.equal(result.header.daBlobCount, '2');

  const expectedHeaderHash = ethers.keccak256(abi.encode(
    ['bytes32', ...headerTypes],
    [ethers.id('TEQOIN_BATCH_HEADER_V5'), ...headerValues(result.header)],
  ));
  assert.equal(result.headerHash, expectedHeaderHash);
  const expectedOutputRoot = ethers.keccak256(abi.encode(
    ['bytes32', 'bytes32', 'bytes32', 'bytes32'],
    [ethers.ZeroHash, result.header.postStateRoot, result.header.l2MessagePasserStorageRoot, result.header.l2EndBlockHash],
  ));
  assert.equal(result.outputRoot, expectedOutputRoot);

  const tuple = `tuple(${headerTypes.join(',')})`;
  const iface = new ethers.Interface([`function submitBatchBlob(${tuple} header)`]);
  const expectedCalldata = iface.encodeFunctionData('submitBatchBlob', [headerValues(result.header)]);
  assert.equal(result.submitCalldata, expectedCalldata);
  const decoded = JSON.parse(native.decodeBatchHeaderV5BlobCalldata(
    Buffer.from(ethers.getBytes(result.submitCalldata)),
  )) as HeaderV5Result;
  assert.deepEqual(decoded.header, result.header);
  assert.equal(decoded.headerHash, result.headerHash);

  assert.throws(() => native.buildExecutionTraceV1([]), /Empty execution trace/);
  assert.throws(() => native.buildBatchHeaderV5BlobJson(
    JSON.stringify(input), raw, compressed, [hash('not-kzg')],
  ), /version-1 KZG/);
  assert.throws(() => native.decodeBatchHeaderV5BlobCalldata(
    Buffer.from(ethers.getBytes(`${result.submitCalldata.slice(0, -2)}00`)),
  ), /calldata|shape|commitment|blob count/i);

  console.log(JSON.stringify({
    ok: true,
    assertions: 17,
    headerHash: result.headerHash,
    outputRoot: result.outputRoot,
    traceRoot: trace.root,
    blobCommitment: result.header.daCommitment,
  }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
