import { strict as assert } from 'assert';
import { ethers } from 'ethers';
import {
  encodeExecutionHeader,
  encodeRawReceipt,
  normalizeRawTransactionForTrie,
} from '../services/l1-v5-evidence-builder';
import { buildBlobDAArtifact } from '../services/l1-blob-da.service';
import { CandidateV5L1VerificationResult } from '../services/candidate-v5-l1-verifier.service';
import { assertVerificationMatchesCandidateState } from './verify-candidate-v5-from-l1';

const hash = (byte: string): string => `0x${byte.repeat(64)}`;
const address = (byte: string): string => `0x${byte.repeat(40)}`;

function verificationResult(): CandidateV5L1VerificationResult {
  return {
    schema: 'teqoin.l1BlobVerification.v1',
    ok: true,
    evidenceHash: hash('a'),
    l1ChainId: '11155111',
    l2ChainId: '420420',
    settlementContract: address('1'),
    l2Bridge: address('2'),
    previousBatchHash: hash('3'),
    eventScanStart: '100',
    expectedFirstParent: hash('4'),
    l1RangeStart: '100',
    l1RangeEnd: '110',
    finalizedAnchor: hash('5'),
    batchTransactionHash: hash('6'),
    headerHash: hash('7'),
    outputRoot: hash('8'),
    batchNumber: '1',
    l2StartBlock: '1000',
    l2EndBlock: '1099',
    l1OriginNumber: '108',
    l1OriginHash: hash('9'),
    preStateRoot: hash('a'),
    postStateRoot: hash('b'),
    transactionsRoot: hash('c'),
    transactionCount: '12',
    withdrawalsRoot: hash('d'),
    withdrawalCount: '2',
    forcedTransactionsRoot: hash('e'),
    forcedTransactionCount: '1',
    compressedDataHash: hash('f'),
    compressedByteSize: '900',
    uncompressedDataHash: hash('1'),
    uncompressedByteSize: '1800',
    blobCount: '1',
    codecVersion: '3',
    compressionVersion: '1',
    lastIncludedDepositSource: null,
    checks: {},
  };
}

function testReceiptEncoding(): void {
  const receipt = {
    transactionHash: hash('1'), blockHash: hash('2'), blockNumber: '0x1', transactionIndex: '0x0',
    type: '0x0', status: '0x1', cumulativeGasUsed: '0x5208', logsBloom: `0x${'00'.repeat(256)}`,
    logs: [{ address: address('3'), topics: [hash('4')], data: '0x1234' }],
  };
  const legacy = encodeRawReceipt(receipt);
  assert.equal(ethers.decodeRlp(legacy)[0], '0x01');
  const typed = encodeRawReceipt({ ...receipt, type: '0x2' });
  assert.equal(typed.slice(0, 4), '0x02');
  assert.throws(() => encodeRawReceipt({ ...receipt, status: '0x00' }), /canonical JSON-RPC quantity/);
}

function testHeaderEncodingForkFieldContinuity(): void {
  const block = {
    number: '0x1', hash: hash('a'), parentHash: hash('1'), sha3Uncles: hash('2'), miner: address('3'),
    stateRoot: hash('4'), transactionsRoot: hash('5'), receiptsRoot: hash('6'),
    logsBloom: `0x${'00'.repeat(256)}`, difficulty: '0x0', gasLimit: '0x1c9c380', gasUsed: '0x5208',
    timestamp: '0x65', extraData: '0x', mixHash: hash('7'), nonce: '0x0000000000000000',
    baseFeePerGas: '0x8', withdrawalsRoot: hash('8'), blobGasUsed: '0x0', excessBlobGas: '0x0',
    parentBeaconBlockRoot: hash('9'), requestsHash: hash('b'), transactions: [],
  };
  assert.ok(ethers.isHexString(encodeExecutionHeader(block)));
  assert.throws(
    () => encodeExecutionHeader({ ...block, withdrawalsRoot: null }),
    /after a missing fork field/,
  );
}

function testCandidateCrossChecks(): void {
  const result = verificationResult();
  const onchain = {
    headerHash: result.headerHash, postStateRoot: result.postStateRoot,
    transactionsRoot: result.transactionsRoot, withdrawalsRoot: result.withdrawalsRoot,
    l1OriginHash: result.l1OriginHash, transactionCount: 12n, withdrawalCount: 2n,
    l1OriginNumber: 108n, codecVersion: 3n, compressionVersion: 1n,
    daMode: 2n, daBlobCount: 1n, forcedTransactionsRoot: result.forcedTransactionsRoot,
    forcedTransactionCount: 1n,
  };
  const submission = {
    batch_number: '1', l2_start_block: '1000', l2_end_block: '1099',
    header_hash: result.headerHash, output_root: result.outputRoot,
    compressed_hash: result.compressedDataHash, compressed_size: '900',
    header_json: { uncompressedDataHash: result.uncompressedDataHash, uncompressedByteSize: '1800' },
  };
  const lifecycle = {
    txHash: result.batchTransactionHash, headerHash: result.headerHash,
    blobVersionedHashes: [hash('0').replace(/^0x0/, '0x1')],
  };
  assert.doesNotThrow(() => assertVerificationMatchesCandidateState({ result, submission, lifecycle, onchain }));
  assert.throws(
    () => assertVerificationMatchesCandidateState({
      result: { ...result, transactionsRoot: hash('0') }, submission, lifecycle, onchain,
    }),
    /transactionsRoot mismatch/,
  );
  assert.throws(
    () => assertVerificationMatchesCandidateState({
      result: { ...result, blobCount: '2' }, submission, lifecycle, onchain,
    }),
    /blobCount mismatch|Blob count differs/,
  );
}

async function testEip4844NetworkWrapperNormalization(): Promise<void> {
  const wallet = ethers.Wallet.createRandom();
  const blob = buildBlobDAArtifact(Buffer.from('canonical block-body transaction'));
  const canonical = await wallet.signTransaction({
    type: 3,
    chainId: 11_155_111n,
    nonce: 0,
    to: address('2'),
    value: 0n,
    gasLimit: 100_000n,
    maxFeePerGas: 10n,
    maxPriorityFeePerGas: 1n,
    maxFeePerBlobGas: 10n,
    data: '0x1234',
    blobVersionedHashes: blob.blobVersionedHashes,
  });
  const fields = ethers.decodeRlp(`0x${canonical.slice(4)}`);
  const networkWrapper = ethers.hexlify(ethers.concat([
    '0x03',
    ethers.encodeRlp([
      fields,
      blob.sidecars.map((sidecar) => sidecar.blob),
      blob.sidecars.map((sidecar) => sidecar.commitment),
      blob.sidecars.map((sidecar) => sidecar.proof),
    ]),
  ]));
  const expectedHash = ethers.keccak256(canonical);
  assert.equal(normalizeRawTransactionForTrie(canonical, expectedHash), canonical.toLowerCase());
  assert.equal(normalizeRawTransactionForTrie(networkWrapper, expectedHash), canonical.toLowerCase());
  assert.throws(
    () => normalizeRawTransactionForTrie(networkWrapper, hash('f')),
    /Cannot normalize canonical transaction/,
  );
}

async function main(): Promise<void> {
  testReceiptEncoding();
  testHeaderEncodingForkFieldContinuity();
  testCandidateCrossChecks();
  await testEip4844NetworkWrapperNormalization();
  console.log(JSON.stringify({ ok: true, assertions: 13 }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : error);
  process.exit(1);
});
