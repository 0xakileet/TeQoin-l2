import assert from 'node:assert/strict';
import { ethers } from 'ethers';

const nativePath = process.env.TEQOIN_CORE_NATIVE_PATH || '/data/TeQoin/teqoin-core';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const native = require(nativePath) as {
  deriveL1OriginTransactionsV1Json(input: string): string;
};

const abi = ethers.AbiCoder.defaultAbiCoder();
const l1ChainId = 11_155_111n;
const l2ChainId = 420_420n;
const settlement = '0x4141414141414141414141414141414141414141';
const l2Bridge = '0x4242424242424242424242424242424242424242';
const depositor = '0xDeaDDEaDDeAdDeAdDEAdDEaddeAddEAdDEAd0001';
const blockHash = `0x${'43'.repeat(32)}`;
const depositTxHash = `0x${'48'.repeat(32)}`;
const forcedTxHash = `0x${'49'.repeat(32)}`;
const depositFrom = '0x4444444444444444444444444444444444444444';
const depositTo = '0x4545454545454545454545454545454545454545';
const forcedFrom = '0x4646464646464646464646464646464646464646';
const forcedTarget = '0x4747474747474747474747474747474747474747';
const depositAmount = 1_000_000n;
const depositNonce = 5n;
const forcedQueueIndex = 7n;
const forcedGas = 300_000n;
const forcedData = ethers.hexlify(ethers.toUtf8Bytes('forced-v2'));

const depositDomain = ethers.id('TEQOIN_DEPOSIT_MESSAGE_V1');
const depositSourceDomain = ethers.id('TEQOIN_DEPOSIT_SOURCE_V1');
const forcedDomain = ethers.id('TEQOIN_FORCED_CALL_V2');
const forcedSourceDomain = ethers.id('TEQOIN_FORCED_SOURCE_V1');

const depositId = ethers.keccak256(abi.encode(
  ['bytes32', 'uint256', 'uint256', 'address', 'address', 'uint256', 'address', 'address', 'address', 'address', 'uint256'],
  [
    depositDomain,
    l1ChainId,
    l2ChainId,
    settlement,
    l2Bridge,
    depositNonce,
    ethers.ZeroAddress,
    ethers.ZeroAddress,
    depositFrom,
    depositTo,
    depositAmount,
  ],
));
const forcedCallHash = ethers.keccak256(abi.encode(
  ['bytes32', 'uint256', 'uint256', 'address', 'uint256', 'address', 'address', 'uint256', 'bytes32'],
  [
    forcedDomain,
    l1ChainId,
    l2ChainId,
    settlement,
    forcedQueueIndex,
    forcedFrom,
    forcedTarget,
    forcedGas,
    ethers.keccak256(forcedData),
  ],
));

const bridgeInterface = new ethers.Interface([
  'event DepositEnqueued(bytes32 indexed depositId,uint256 indexed nonce,address indexed from,address to,address l1Token,address l2Token,uint256 amount,uint16 formatVersion)',
  'event ForcedCallEnqueued(uint256 indexed queueIndex,bytes32 indexed queueId,address indexed enqueuer,address target,uint64 gasLimit,uint64 enqueuedAt,uint64 inclusionDeadline,uint16 formatVersion,bytes data)',
]);
const depositLog = bridgeInterface.encodeEventLog(
  bridgeInterface.getEvent('DepositEnqueued')!,
  [
    depositId,
    depositNonce,
    depositFrom,
    depositTo,
    ethers.ZeroAddress,
    ethers.ZeroAddress,
    depositAmount,
    1,
  ],
);
const forcedLog = bridgeInterface.encodeEventLog(
  bridgeInterface.getEvent('ForcedCallEnqueued')!,
  [
    forcedQueueIndex,
    forcedCallHash,
    forcedFrom,
    forcedTarget,
    forcedGas,
    1_699_999_000n,
    1_700_010_000n,
    2,
    forcedData,
  ],
);

const input = {
  l1ChainId: l1ChainId.toString(),
  l2ChainId: l2ChainId.toString(),
  settlementContract: settlement,
  l2Bridge,
  canonicalBlocks: [
    { number: '99', hash: `0x${'40'.repeat(32)}` },
    { number: '100', hash: blockHash },
  ],
  previousDepositSource: null,
  forcedQueueStart: forcedQueueIndex.toString(),
  events: [
    {
      source: source('100', '2', '3', blockHash, depositTxHash),
      address: settlement,
      topics: depositLog.topics,
      data: depositLog.data,
      receiptSuccess: true,
    },
    {
      source: source('100', '4', '5', blockHash, forcedTxHash),
      address: settlement,
      topics: forcedLog.topics,
      data: forcedLog.data,
      receiptSuccess: true,
    },
  ],
};

const output = JSON.parse(native.deriveL1OriginTransactionsV1Json(JSON.stringify(input)));
assert.equal(output.l1OriginNumber, '100');
assert.equal(output.forcedQueueStart, '7');
assert.equal(output.forcedQueueEnd, '8');
assert.equal(output.totalGasLimit, '500000');
assert.deepEqual(output.transactions.map((transaction: { kind: string }) => transaction.kind), [
  'deposit',
  'forced',
]);

const depositSourceHash = ethers.keccak256(abi.encode(
  ['bytes32', 'uint256', 'address', 'bytes32', 'bytes32', 'uint256', 'bytes32'],
  [depositSourceDomain, l1ChainId, settlement, blockHash, depositTxHash, 3n, depositId],
));
const forcedSourceHash = ethers.keccak256(abi.encode(
  ['bytes32', 'uint256', 'address', 'bytes32', 'bytes32', 'uint256', 'uint256', 'bytes32'],
  [forcedSourceDomain, l1ChainId, settlement, blockHash, forcedTxHash, 5n, forcedQueueIndex, forcedCallHash],
));
const processDeposit = new ethers.Interface([
  'function processDeposit((uint256 sourceChainId,uint256 destinationChainId,address l1Bridge,address l2Bridge,uint256 nonce,address l1Token,address l2Token,address from,address to,uint256 amount) message)',
]);
const depositCalldata = processDeposit.encodeFunctionData('processDeposit', [[
  l1ChainId,
  l2ChainId,
  settlement,
  l2Bridge,
  depositNonce,
  ethers.ZeroAddress,
  ethers.ZeroAddress,
  depositFrom,
  depositTo,
  depositAmount,
]]);
const expectedDeposit = encodeOrigin([
  depositSourceHash,
  depositor,
  l2Bridge,
  depositAmount,
  depositAmount,
  200_000n,
  depositCalldata,
]);
const expectedForced = encodeOrigin([
  forcedSourceHash,
  forcedFrom,
  forcedTarget,
  0n,
  0n,
  forcedGas,
  forcedData,
]);

assert.equal(output.transactions[0].encoded, expectedDeposit);
assert.equal(output.transactions[0].hash, ethers.keccak256(expectedDeposit));
assert.equal(output.transactions[1].encoded, expectedForced);
assert.equal(output.transactions[1].hash, ethers.keccak256(expectedForced));
assert.equal(output.deposits[0].sourceHash, depositSourceHash);
assert.equal(output.forcedCalls[0].sourceHash, forcedSourceHash);
assert.equal(output.deposits[0].source.logIndex, '3');
assert.equal(output.forcedCalls[0].source.logIndex, '5');

const failedReceipt = structuredClone(input);
failedReceipt.events[0].receiptSuccess = false;
assert.throws(
  () => native.deriveL1OriginTransactionsV1Json(JSON.stringify(failedReceipt)),
  /successful canonical settlement receipt/,
);

console.log('L1-origin V1 Rust/TypeScript golden vector: PASS');

function source(
  blockNumber: string,
  transactionIndex: string,
  logIndex: string,
  sourceBlockHash: string,
  transactionHash: string,
) {
  return { blockNumber, transactionIndex, logIndex, blockHash: sourceBlockHash, transactionHash };
}

function encodeOrigin(
  fields: [string, string, string, bigint, bigint, bigint, string],
): string {
  const [sourceHash, from, to, mint, value, gasLimit, data] = fields;
  return ethers.concat([
    '0x7e',
    ethers.encodeRlp([
      sourceHash,
      from,
      to,
      rlpUint(mint),
      rlpUint(value),
      rlpUint(gasLimit),
      '0x',
      data,
    ]),
  ]).toLowerCase();
}

function rlpUint(value: bigint): string {
  return value === 0n ? '0x' : ethers.toBeHex(value);
}
