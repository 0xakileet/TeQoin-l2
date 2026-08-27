import { ethers } from 'ethers';
import {
  FaultProofBatchV3Builder,
  JsonRpcProviderLike,
  NativeFaultProofCodecV3,
} from '../services/fault-proof-batch-v3-builder';

const native = require(process.env.TEQOIN_CORE_NATIVE_PATH || '/data/TeQoin/teqoin-core') as NativeFaultProofCodecV3;
const hash = (byte: string) => `0x${byte.repeat(64)}`;
const address = (byte: string) => `0x${byte.repeat(20)}`;
const quantity = (value: bigint | number) => `0x${BigInt(value).toString(16)}`;

async function fixture(): Promise<{ provider: MockProvider; context: any; raw: string }> {
  const wallet = new ethers.Wallet(`0x${'11'.repeat(32)}`);
  const raw = await wallet.signTransaction({
    type: 2,
    chainId: 420420,
    nonce: 0,
    maxPriorityFeePerGas: 1n,
    maxFeePerGas: 10n,
    gasLimit: 21_000n,
    to: address('22'),
    value: 1n,
  });
  const txHash = ethers.keccak256(raw);
  const l2Bridge = address('33');
  const messagePasser = address('44');
  const settlement = address('55');
  const from = wallet.address;
  const to = address('66');
  const nonce = 7n;
  const amount = 123n;
  const domain = ethers.id('TEQOIN_WITHDRAWAL_MESSAGE_V3');
  const withdrawalId = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
    ['bytes32', 'uint256', 'uint256', 'address', 'address', 'address', 'uint256', 'address', 'address', 'address', 'uint256'],
    [domain, 420420n, 11155111n, messagePasser, l2Bridge, settlement, nonce, ethers.ZeroAddress, from, to, amount],
  ));
  const eventInterface = new ethers.Interface([
    'event WithdrawalMessagePassed(bytes32 indexed withdrawalId,uint256 indexed nonce,address indexed from,address to,address l1Token,uint256 amount,uint16 formatVersion)',
  ]);
  const event = eventInterface.encodeEventLog(eventInterface.getEvent('WithdrawalMessagePassed')!, [
    withdrawalId,
    nonce,
    from,
    to,
    ethers.ZeroAddress,
    amount,
    3,
  ]);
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
    miner: address('77'),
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
    logs: [{
      address: messagePasser,
      topics: event.topics,
      data: event.data,
      logIndex: quantity(0),
      transactionIndex: quantity(0),
      transactionHash: txHash,
      blockHash: block.hash,
      blockNumber: block.number,
      removed: false,
    }],
  }];
  const provider = new MockProvider(parent, block, raw, receipts);
  const context = {
    l2ChainId: 420420n,
    l1ChainId: 11155111n,
    settlementContract: settlement,
    l2Bridge,
    l2MessagePasser: messagePasser,
    batchNumber: 9n,
    l2StartBlock: 100n,
    l2EndBlock: 100n,
    configVersion: 2n,
    configHash: hash('3'),
    forcedQueueStart: 7n,
    blockMetadata: new Map([[100n, {
      l1OriginNumber: 50n,
      l1OriginHash: hash('4'),
      deposits: [],
      forcedCalls: [],
    }]]),
  };
  return { provider, context, raw };
}

class MockProvider implements JsonRpcProviderLike {
  constructor(
    private readonly parent: any,
    private readonly block: any,
    private readonly raw: string,
    private readonly receipts: any[],
  ) {}

  async send(method: string, params: unknown[]): Promise<unknown> {
    if (method === 'eth_getBlockByNumber') {
      if (params[0] === this.parent.number) return this.parent;
      if (params[0] === this.block.number) return this.block;
      return null;
    }
    if (method === 'eth_getRawTransactionByHash') return this.raw;
    if (method === 'eth_getBlockReceipts') return this.receipts;
    throw new Error(`Unexpected RPC method ${method}`);
  }
}

async function expectReject(label: string, operation: () => Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await operation();
    throw new Error(`${label}: expected rejection`);
  } catch (error: any) {
    if (!pattern.test(error?.message || String(error))) throw error;
  }
}

async function main(): Promise<void> {
  const base = await fixture();
  const artifact = await new FaultProofBatchV3Builder(base.provider, native).build(base.context);
  if (artifact.summary.codecVersion !== 3 || artifact.summary.withdrawalCount !== 1) {
    throw new Error('Codec V3 positive fixture produced incorrect summary');
  }
  if (artifact.data.subarray(0, 4).toString('ascii') !== 'TQF3') {
    throw new Error('Codec V3 artifact magic mismatch');
  }

  const missingMetadata = await fixture();
  missingMetadata.context.blockMetadata = new Map();
  await expectReject(
    'missing metadata',
    () => new FaultProofBatchV3Builder(missingMetadata.provider, native).build(missingMetadata.context),
    /Missing deterministic L1-origin metadata/,
  );

  const badRaw = await fixture();
  const alteredRaw = `${badRaw.raw.slice(0, -2)}${badRaw.raw.endsWith('00') ? '01' : '00'}`;
  const badRawProvider = new MockProvider(
    (badRaw.provider as any).parent,
    (badRaw.provider as any).block,
    alteredRaw,
    (badRaw.provider as any).receipts,
  );
  await expectReject(
    'raw hash mismatch',
    () => new FaultProofBatchV3Builder(badRawProvider, native).build(badRaw.context),
    /Raw transaction hash mismatch/,
  );

  const missingReceipts = await fixture();
  const noReceiptProvider = new MockProvider(
    (missingReceipts.provider as any).parent,
    (missingReceipts.provider as any).block,
    missingReceipts.raw,
    [],
  );
  await expectReject(
    'receipt mismatch',
    () => new FaultProofBatchV3Builder(noReceiptProvider, native).build(missingReceipts.context),
    /Receipt count mismatch/,
  );

  console.log(JSON.stringify({
    ok: true,
    positive: {
      codecVersion: artifact.summary.codecVersion,
      batchHash: artifact.summary.hash,
      transactionsRoot: artifact.summary.transactionsRoot,
      withdrawalsRoot: artifact.summary.withdrawalsRoot,
      wireSize: artifact.summary.size,
      rawTransactionBytes: artifact.rawTransactionBytes,
      receiptCount: artifact.receiptCount,
    },
    negativeCases: ['missing L1-origin metadata', 'raw transaction hash mismatch', 'receipt count mismatch'],
  }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
