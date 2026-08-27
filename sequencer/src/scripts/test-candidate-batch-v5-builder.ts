import assert from 'assert';
import { ethers } from 'ethers';
import {
  CandidateBatchV5Builder,
  NativeBatchHeaderV5,
} from '../services/candidate-batch-v5-builder';
import { JsonRpcProviderLike } from '../services/fault-proof-batch-v3-builder';

const native = require(
  process.env.TEQOIN_CORE_NATIVE_PATH || '/data/TeQoin/teqoin-core',
) as NativeBatchHeaderV5;
const address = (byte: string) => `0x${byte.repeat(40)}`;
const hash = (byte: string) => `0x${byte.repeat(64)}`;
const quantity = (value: bigint | number) => `0x${BigInt(value).toString(16)}`;

class CandidateMockProvider implements JsonRpcProviderLike {
  readonly parent: any;
  readonly block: any;
  readonly raw: string;
  readonly receipts: any[];
  readonly messagePasser: string;
  readonly storageRoot: string;
  wrongProofAddress = false;
  changeTerminalAfterProof = false;
  private proofRead = false;

  constructor(input: {
    parent: any;
    block: any;
    raw: string;
    receipts: any[];
    messagePasser: string;
    storageRoot: string;
  }) {
    Object.assign(this, input);
    this.parent = input.parent;
    this.block = input.block;
    this.raw = input.raw;
    this.receipts = input.receipts;
    this.messagePasser = input.messagePasser;
    this.storageRoot = input.storageRoot;
  }

  async send(method: string, params: unknown[]): Promise<unknown> {
    if (method === 'eth_getBlockByNumber') {
      if (params[0] === this.parent.number) return this.parent;
      if (params[0] === this.block.number) {
        if (this.changeTerminalAfterProof && this.proofRead) {
          return { ...this.block, hash: hash('9') };
        }
        return this.block;
      }
      return null;
    }
    if (method === 'eth_getRawTransactionByHash') return this.raw;
    if (method === 'eth_getBlockReceipts') return this.receipts;
    if (method === 'eth_getProof') {
      this.proofRead = true;
      return {
        address: this.wrongProofAddress ? address('9') : this.messagePasser,
        storageHash: this.storageRoot,
      };
    }
    throw new Error(`Unexpected RPC method ${method}`);
  }
}

async function fixture(): Promise<{ provider: CandidateMockProvider; context: any }> {
  const wallet = new ethers.Wallet(`0x${'11'.repeat(32)}`);
  const raw = await wallet.signTransaction({
    type: 2,
    chainId: 420420,
    nonce: 0,
    maxPriorityFeePerGas: 1n,
    maxFeePerGas: 10n,
    gasLimit: 21_000n,
    to: address('2'),
    value: 1n,
  });
  const txHash = ethers.keccak256(raw);
  const parent = {
    number: quantity(99),
    hash: hash('a'),
    stateRoot: hash('b'),
    transactions: [],
  };
  const block = {
    number: quantity(100),
    hash: hash('c'),
    parentHash: parent.hash,
    stateRoot: hash('d'),
    transactionsRoot: hash('e'),
    receiptsRoot: hash('f'),
    logsBloom: `0x${'00'.repeat(256)}`,
    miner: address('7'),
    gasLimit: quantity(30_000_000),
    gasUsed: quantity(21_000),
    timestamp: quantity(1_700_000_000),
    baseFeePerGas: quantity(1_000_000_000),
    mixHash: hash('1'),
    extraData: '0x7465716f696e',
    parentBeaconBlockRoot: hash('2'),
    transactions: [txHash],
  };
  const receipts = [{
    transactionHash: txHash,
    transactionIndex: quantity(0),
    blockHash: block.hash,
    blockNumber: block.number,
    logs: [],
  }];
  const messagePasser = address('4');
  const provider = new CandidateMockProvider({
    parent,
    block,
    raw,
    receipts,
    messagePasser,
    storageRoot: hash('8'),
  });
  const context = {
    l2ChainId: 420420n,
    l1ChainId: 11155111n,
    settlementContract: address('5'),
    l2Bridge: address('3'),
    l2MessagePasser: messagePasser,
    batchNumber: 9n,
    l2StartBlock: 100n,
    l2EndBlock: 100n,
    configVersion: 2n,
    configHash: hash('3'),
    forcedQueueStart: 7n,
    parentBatchHash: hash('6'),
    blockMetadata: new Map([[100n, {
      l1OriginNumber: 50n,
      l1OriginHash: hash('4'),
      deposits: [],
      forcedCalls: [],
    }]]),
  };
  return { provider, context };
}

async function expectReject(
  operation: () => Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  try {
    await operation();
    throw new Error('Expected rejection');
  } catch (error: any) {
    if (!pattern.test(error?.message || String(error))) throw error;
  }
}

async function main(): Promise<void> {
  const positive = await fixture();
  const artifact = await new CandidateBatchV5Builder(
    positive.provider,
    native,
  ).build(positive.context);
  assert.equal(artifact.header.header.codecVersion, '3');
  assert.equal(artifact.header.header.compressionVersion, '1');
  assert.equal(artifact.header.header.daMode, '2');
  assert.equal(artifact.header.header.l2MessagePasserStorageRoot, hash('8'));
  assert.equal(artifact.trace.traceLength, 2);
  assert.equal(artifact.trace.model, 'block-state-v1');
  assert.equal(artifact.compression.algorithm, 'zstd');
  assert.equal(artifact.compression.rawSize, artifact.codec.data.length);
  assert.equal(artifact.compression.compressedSize, artifact.compression.data.length);
  assert.equal(artifact.blob.batchDataHash, ethers.keccak256(artifact.compression.data));
  assert.deepEqual(artifact.header.blobVersionedHashes, artifact.blob.blobVersionedHashes);
  assert.equal(artifact.header.header.compressedDataHash, artifact.blob.batchDataHash);
  assert.equal(artifact.header.header.uncompressedDataHash, ethers.keccak256(artifact.codec.data));
  assert.equal(artifact.header.header.transactionCount, '1');
  assert.equal(artifact.header.header.withdrawalCount, '0');

  const tentative = await fixture();
  tentative.provider.wrongProofAddress = true;
  tentative.context.blockOverrides = new Map([[100n, {
    rpcBlock: tentative.provider.block,
    rawTransactions: [tentative.provider.raw],
    receipts: tentative.provider.receipts,
  }]]);
  tentative.context.terminalMessagePasserProof = {
    blockNumber: 100n,
    blockHash: tentative.provider.block.hash,
    stateRoot: tentative.provider.block.stateRoot,
    storageRoot: hash('8'),
  };
  const tentativeArtifact = await new CandidateBatchV5Builder(
    tentative.provider,
    native,
  ).build(tentative.context);
  assert.equal(tentativeArtifact.header.headerHash, artifact.header.headerHash);
  assert.equal(tentativeArtifact.messagePasserStorageRoot, hash('8'));

  const wrongTentativeProof = await fixture();
  wrongTentativeProof.context.blockOverrides = new Map([[100n, {
    rpcBlock: wrongTentativeProof.provider.block,
    rawTransactions: [wrongTentativeProof.provider.raw],
    receipts: wrongTentativeProof.provider.receipts,
  }]]);
  wrongTentativeProof.context.terminalMessagePasserProof = {
    blockNumber: 100n,
    blockHash: hash('9'),
    stateRoot: wrongTentativeProof.provider.block.stateRoot,
    storageRoot: hash('8'),
  };
  await expectReject(
    () => new CandidateBatchV5Builder(wrongTentativeProof.provider, native).build(wrongTentativeProof.context),
    /bound to the wrong Engine payload/,
  );

  const zeroBeaconRoot = await fixture();
  zeroBeaconRoot.provider.block.parentBeaconBlockRoot = ethers.ZeroHash;
  const zeroBeaconArtifact = await new CandidateBatchV5Builder(
    zeroBeaconRoot.provider,
    native,
  ).build(zeroBeaconRoot.context);
  assert.equal(zeroBeaconArtifact.codec.summary.transactionCount, 1);

  const malformedBeaconRoot = await fixture();
  malformedBeaconRoot.provider.block.parentBeaconBlockRoot = '0x01';
  await expectReject(
    () => new CandidateBatchV5Builder(malformedBeaconRoot.provider, native).build(malformedBeaconRoot.context),
    /parentBeaconBlockRoot must be bytes32/,
  );

  const wrongProof = await fixture();
  wrongProof.provider.wrongProofAddress = true;
  await expectReject(
    () => new CandidateBatchV5Builder(wrongProof.provider, native).build(wrongProof.context),
    /wrong message passer account/,
  );

  const changedBlock = await fixture();
  changedBlock.provider.changeTerminalAfterProof = true;
  await expectReject(
    () => new CandidateBatchV5Builder(changedBlock.provider, native).build(changedBlock.context),
    /changed while reading message passer proof/,
  );

  const missingMetadata = await fixture();
  missingMetadata.context.blockMetadata = new Map();
  await expectReject(
    () => new CandidateBatchV5Builder(missingMetadata.provider, native).build(missingMetadata.context),
    /Missing deterministic L1-origin metadata/,
  );

  console.log(JSON.stringify({
    ok: true,
    assertions: 22,
    negativeCases: [
      'malformed parent beacon block root',
      'wrong EIP-1186 account',
      'terminal block changed during proof read',
      'missing durable origin metadata',
      'tentative Engine proof bound to wrong payload',
    ],
    artifact: {
      codecBytes: artifact.codec.data.length,
      compressedBytes: artifact.compression.data.length,
      blobCount: artifact.blob.blobVersionedHashes.length,
      headerHash: artifact.header.headerHash,
      outputRoot: artifact.header.outputRoot,
      executionTraceRoot: artifact.trace.root,
    },
  }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
