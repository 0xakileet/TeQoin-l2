import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import {
  OriginEventRow,
  PreparedOriginBlock,
  selectOriginRows,
} from '../database/l1-origin.repository';
import {
  assertOriginPayloadPrefix,
  isOriginBatchStart,
} from '../services/l1-origin-derivation.service';

const depositA = row('deposit', null, 30_000n, 1);
const depositB = row('deposit', null, 30_000n, 2);
const depositC = row('deposit', null, 30_000n, 5);
const forcedA = row('forced', 7n, 80_000n, 3);
const forcedB = row('forced', 8n, 10_000n, 4);

assert.equal(isOriginBatchStart(1_001n, 1_001n, 100n), true);
assert.equal(isOriginBatchStart(1_101n, 1_001n, 100n), true);
assert.equal(isOriginBatchStart(1_100n, 1_001n, 100n), false);
assert.equal(isOriginBatchStart(1_000n, 1_001n, 100n), false);

const reserved = selectOriginRows([depositA], [forcedA], 7n, {
  allowForced: true,
  maxTransactions: 10,
  maxGas: 100_000n,
});
assert.deepEqual(reserved.forcedCalls.map((item) => item.queue_index), ['7']);
assert.equal(reserved.deposits.length, 0, 'forced call must reserve capacity before deposits');

const allFit = selectOriginRows([depositA, depositB], [forcedA, forcedB], 7n, {
  allowForced: true,
  maxTransactions: 4,
  maxGas: 150_000n,
});
assert.deepEqual(allFit.deposits, [depositA, depositB]);
assert.deepEqual(allFit.forcedCalls, [forcedA, forcedB]);
assert.equal(allFit.gas, 150_000n);

const nonBoundary = selectOriginRows([depositA], [forcedA], 7n, {
  allowForced: false,
  maxTransactions: 4,
  maxGas: 150_000n,
});
assert.deepEqual(nonBoundary.deposits, [depositA]);
assert.equal(nonBoundary.forcedCalls.length, 0);

const txBound = selectOriginRows([depositA, depositB, depositC], [], 7n, {
  allowForced: false,
  maxTransactions: 2,
  maxGas: 150_000n,
});
assert.deepEqual(txBound.deposits, [depositA, depositB]);

const forcedGasBound = selectOriginRows([], [
  row('forced', 7n, 5_000_000n, 6),
  row('forced', 8n, 5_000_000n, 7),
  row('forced', 9n, 5_000_000n, 8),
], 7n, {
  allowForced: true,
  maxTransactions: 256,
  maxGas: 10_000_000n,
});
assert.equal(forcedGasBound.forcedCalls.length, 2, 'gas-saturated forced prefix must remain serviceable');
assert.equal(forcedGasBound.gas, 10_000_000n);

assert.throws(
  () => selectOriginRows([], [forcedB], 7n, {
    allowForced: true,
    maxTransactions: 2,
    maxGas: 150_000n,
  }),
  /Forced queue discontinuity/,
);
assert.throws(
  () => selectOriginRows([], [forcedA], 7n, {
    allowForced: true,
    maxTransactions: 2,
    maxGas: 79_999n,
  }),
  /cannot fit/,
);
assert.throws(
  () => selectOriginRows([row('deposit', null, 50_000n, 9)], [], 7n, {
    allowForced: false,
    maxTransactions: 2,
    maxGas: 42_000n,
  }),
  /cannot fit/,
);
assert.throws(
  () => selectOriginRows([], [], 0n, {
    allowForced: true,
    maxTransactions: 1,
    maxGas: 100_000n,
  }),
  /Invalid L1-origin block selection limits/,
);

const rawA = '0x7ec101';
const rawB = '0x7ec102';
const prepared: PreparedOriginBlock = {
  l2BlockNumber: 1_001n,
  l1OriginNumber: 100n,
  l1OriginHash: hash(9),
  rawTransactions: [rawA, rawB],
  transactionHashes: [ethers.keccak256(rawA), ethers.keccak256(rawB)],
  deposits: [],
  forcedCalls: [],
  noTxPool: false,
  consensusContext: {
    schema: 'teqoin-origin-consensus-context-v1',
    batchNumber: '1',
    batchStartL2Block: '1001',
    configVersion: '1',
    configHash: hash(30),
    blocksPerBatch: '100',
    l2BlockGasLimit: '30000000',
    l2BlockTimeSeconds: '5',
    maxSequencerDriftSeconds: '1800',
    maxL1OriginLagBlocks: '192',
    originMaxTransactionsPerBlock: 256,
    originMaxGasPerBlock: '10000000',
    maxForcedCallGas: '5000000',
    batchCodecVersion: '3',
    batchCompressionVersion: '1',
    l1Header: {
      number: '100',
      hash: hash(9),
      stateRoot: hash(31),
      timestamp: '1700000000',
      gasLimit: '30000000',
      prevRandao: hash(32),
      parentBeaconBlockRoot: hash(33),
    },
  },
};
assert.doesNotThrow(() => assertOriginPayloadPrefix(prepared, {
  blockNumber: '0x3e9',
  transactions: [rawA, rawB, '0x02c0'],
}));
assert.throws(() => assertOriginPayloadPrefix(prepared, {
  blockNumber: '0x3e9',
  transactions: [rawA],
}), /omitted/);
assert.throws(() => assertOriginPayloadPrefix(prepared, {
  blockNumber: '0x3e9',
  transactions: [rawB, rawA],
}), /prefix mismatch/);
assert.throws(() => assertOriginPayloadPrefix(prepared, {
  blockNumber: '0x3ea',
  transactions: [rawA, rawB],
}), /block mismatch/);

console.log('L1-origin durable pipeline tests: PASS');

function row(
  kind: 'deposit' | 'forced',
  queueIndex: bigint | null,
  gasLimit: bigint,
  marker: number,
): OriginEventRow {
  return {
    source_hash: hash(marker),
    kind,
    l1_block_number: '100',
    l1_block_hash: hash(100),
    l1_transaction_index: marker,
    l1_transaction_hash: hash(marker + 10),
    l1_log_index: marker,
    queue_index: queueIndex?.toString() ?? null,
    gas_limit: gasLimit.toString(),
    raw_transaction: Buffer.from([0x7e, marker]),
    transaction_hash: hash(marker + 20),
    record_json: {} as never,
    status: 'DISCOVERED',
  };
}

function hash(marker: number): string {
  return `0x${marker.toString(16).padStart(64, '0')}`;
}
