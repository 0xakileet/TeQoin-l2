import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateBlockActivity } from './block-activity';
import { Log, Transaction } from '../types';

const ERC20_TRANSFER_TOPIC0 =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

function transaction(hash: string, value: string): Transaction {
  return {
    hash,
    blockNumber: 1n,
    transactionIndex: 0,
    fromAddress: '0x0000000000000000000000000000000000000001',
    toAddress: '0x0000000000000000000000000000000000000002',
    value,
    gasPrice: 1n,
    gasUsed: 21_000n,
    gasLimit: 21_000n,
    effectiveGasPrice: 1n,
    maxFeePerGas: null,
    maxPriorityFeePerGas: null,
    baseFeePerGas: null,
    txType: 0,
    input: '0x',
    nonce: 0n,
    status: true,
    timestamp: 1n,
  };
}

function log(transactionHash: string, topic0: string | null): Log {
  return {
    transactionHash,
    blockNumber: 1n,
    logIndex: 0,
    address: '0x0000000000000000000000000000000000000003',
    topic0,
    topic1: null,
    topic2: null,
    topic3: null,
    data: '0x',
  };
}

test('block activity counts unique ERC-20 transactions and native value independently', () => {
  const transactions = [transaction('0x01', '0'), transaction('0x02', '25')];
  const logs = [
    log('0x01', ERC20_TRANSFER_TOPIC0),
    log('0x01', ERC20_TRANSFER_TOPIC0.toUpperCase()),
    log('0x02', null),
  ];

  assert.deepEqual(calculateBlockActivity(transactions, logs), {
    transactionCount: 2,
    nativeSendTransactionCount: 1,
    erc20TransactionCount: 1,
  });
});
