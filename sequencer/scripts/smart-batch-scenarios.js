#!/usr/bin/env node
const assert = require('assert');
const { ethers } = require('ethers');
const { MerkleTree } = require('merkletreejs');

const {
  chooseSmartBatchPlan,
  estimateBatchWireBytes,
} = require('../dist/services/batch-planner');

const native = require('/data/TeQoin/teqoin-core');

const EMPTY_ROOT = ethers.keccak256(new Uint8Array());

function candidate(endBlock, txCount, withdrawalCount = 10, txBytes = txCount * 32, feeGwei = 10n) {
  return {
    endBlock: BigInt(endBlock),
    txCount,
    txBytes,
    withdrawalCount,
    l1MaxFeePerGasWei: ethers.parseUnits(feeGwei.toString(), 'gwei'),
  };
}

function baseInput(overrides = {}) {
  return {
    lastSubmittedBlock: 1000n,
    currentBlock: 1500n,
    batchSize: 100n,
    maxBlockStep: 500n,
    maxTxCount: 9500,
    maxEncodedBytes: 15 * 1024 * 1024,
    maxDelayBlocks: 500n,
    urgentWithdrawalCount: 0,
    urgentWithdrawalThreshold: 250,
    cheapGasMaxFeeWei: undefined,
    candidates: [
      candidate(1100, 100),
      candidate(1200, 200),
      candidate(1300, 300),
      candidate(1400, 400),
      candidate(1500, 500),
    ],
    ...overrides,
  };
}

function run(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, error: error.message });
  }
}

function txRoot(hashes) {
  if (hashes.length === 0) return EMPTY_ROOT;
  const leaves = hashes.map((hash) =>
    Buffer.from(ethers.keccak256(Buffer.from(hash.slice(2), 'hex')).slice(2), 'hex')
  );
  return new MerkleTree(leaves, ethers.keccak256, { sortPairs: true }).getHexRoot();
}

function txHash(i) {
  return ethers.keccak256(ethers.toUtf8Bytes(`tx-${i}`));
}

function withdrawal(i) {
  return {
    withdrawalId: ethers.keccak256(ethers.toUtf8Bytes(`withdrawal-${i}`)),
    tokenAddress: i % 2 === 0
      ? '0x0000000000000000000000000000000000000000'
      : '0x3c4754c69ec92F6C2dA994F5b0DBd5c5Bbaea33E',
    recipient: `0x${(BigInt(i + 1)).toString(16).padStart(40, '0')}`,
    amount: String(1000n + BigInt(i)),
  };
}

function withdrawalsRoot(withdrawals) {
  if (withdrawals.length === 0) return EMPTY_ROOT;
  return native.buildTreeWithAllProofs(withdrawals).root;
}

function encodeBatch({ txs, withdrawals, txRootOverride, wdRootOverride }) {
  const root = txRoot(txs);
  const wdRoot = withdrawalsRoot(withdrawals);
  return native.encodeBatch(
    {
      batchNumber: 11,
      l2StartBlock: 1001,
      l2EndBlock: 1100,
      timestamp: 1770000000,
      preStateRoot: txHash('pre'),
      postStateRoot: txHash('post'),
      transactionsRoot: txRootOverride || root,
      withdrawalsRoot: wdRootOverride || wdRoot,
    },
    txs.map((hash) => Buffer.from(hash.slice(2), 'hex')),
    withdrawals
  );
}

const results = [];

run('01 estimate empty wire size is header', () => {
  assert.strictEqual(estimateBatchWireBytes(0, 0, 0), 165);
});

run('02 estimate includes tx prefixes bytes and withdrawals', () => {
  assert.strictEqual(estimateBatchWireBytes(2, 64, 3), 165 + 8 + 64 + 312);
});

run('03 planner selects max candidate in safe low-load window', () => {
  assert.strictEqual(chooseSmartBatchPlan(baseInput()).endBlock, 1500n);
});

run('04 planner exact normal boundary works', () => {
  const plan = chooseSmartBatchPlan(baseInput({ currentBlock: 1100n, candidates: [candidate(1100, 1)] }));
  assert.strictEqual(plan.endBlock, 1100n);
});

run('05 planner rejects when current not beyond last submitted', () => {
  assert.throws(() => chooseSmartBatchPlan(baseInput({ currentBlock: 1000n })));
});

run('06 planner rejects before next boundary', () => {
  assert.throws(() => chooseSmartBatchPlan(baseInput({ currentBlock: 1099n })));
});

run('07 planner rejects invalid batch size', () => {
  assert.throws(() => chooseSmartBatchPlan(baseInput({ batchSize: 0n })));
});

run('08 urgent withdrawals force normal boundary', () => {
  const plan = chooseSmartBatchPlan(baseInput({ urgentWithdrawalCount: 250 }));
  assert.strictEqual(plan.endBlock, 1100n);
  assert.strictEqual(plan.reason, 'urgent-withdrawals');
});

run('09 urgent threshold zero disables urgent forcing', () => {
  const plan = chooseSmartBatchPlan(baseInput({ urgentWithdrawalThreshold: 0, urgentWithdrawalCount: 999 }));
  assert.strictEqual(plan.endBlock, 1500n);
});

run('10 max tx count stops at previous safe candidate', () => {
  const plan = chooseSmartBatchPlan(baseInput({ maxTxCount: 250 }));
  assert.strictEqual(plan.endBlock, 1200n);
  assert.strictEqual(plan.reason, 'max-tx-count');
});

run('11 max tx count overflow at first candidate still returns first', () => {
  const plan = chooseSmartBatchPlan(baseInput({ maxTxCount: 50 }));
  assert.strictEqual(plan.endBlock, 1100n);
});

run('12 max wire bytes stops at previous safe candidate', () => {
  const plan = chooseSmartBatchPlan(baseInput({ maxEncodedBytes: estimateBatchWireBytes(250, 250 * 32, 10) }));
  assert.strictEqual(plan.endBlock, 1200n);
  assert.strictEqual(plan.reason, 'max-wire-bytes');
});

run('13 max delay returns delay candidate', () => {
  const plan = chooseSmartBatchPlan(baseInput({ maxDelayBlocks: 200n }));
  assert.strictEqual(plan.endBlock, 1200n);
  assert.strictEqual(plan.reason, 'max-delay');
});

run('14 max block step caps far candidates', () => {
  const plan = chooseSmartBatchPlan(baseInput({ maxBlockStep: 200n }));
  assert.strictEqual(plan.endBlock, 1200n);
});

run('15 candidates are sorted internally', () => {
  const plan = chooseSmartBatchPlan(baseInput({ candidates: [candidate(1300, 3), candidate(1100, 1), candidate(1200, 2)] }));
  assert.strictEqual(plan.endBlock, 1300n);
});

run('16 no usable candidates rejected', () => {
  assert.throws(() => chooseSmartBatchPlan(baseInput({ candidates: [candidate(900, 1)] })));
});

run('17 cheap gas window can extend to max candidate', () => {
  const plan = chooseSmartBatchPlan(baseInput({
    cheapGasMaxFeeWei: ethers.parseUnits('20', 'gwei'),
    maxDelayBlocks: 1000n,
  }));
  assert.strictEqual(plan.endBlock, 1500n);
  assert.strictEqual(plan.reason, 'cheap-gas-window');
});

run('18 expensive gas still extends if under caps', () => {
  const plan = chooseSmartBatchPlan(baseInput({ cheapGasMaxFeeWei: ethers.parseUnits('1', 'gwei') }));
  assert.strictEqual(plan.endBlock, 1500n);
});

run('19 planner preserves start block', () => {
  assert.strictEqual(chooseSmartBatchPlan(baseInput()).startBlock, 1001n);
});

run('20 planner computes batch number from selected end', () => {
  assert.strictEqual(chooseSmartBatchPlan(baseInput()).batchNumber, 15n);
});

run('21 tx root empty matches keccak empty', () => {
  assert.strictEqual(txRoot([]), EMPTY_ROOT);
});

run('22 tx root is deterministic', () => {
  const hashes = [txHash(1), txHash(2), txHash(3)];
  assert.strictEqual(txRoot(hashes), txRoot(hashes));
});

run('23 rust codec encodes tx-only batch', () => {
  const encoded = encodeBatch({ txs: [txHash(1), txHash(2)], withdrawals: [] });
  assert(native.validateBatch(encoded.data).valid);
  assert.strictEqual(encoded.txCount, 2);
  assert.strictEqual(encoded.withdrawalCount, 0);
});

run('24 rust codec encodes withdrawal-only batch', () => {
  const encoded = encodeBatch({ txs: [], withdrawals: [withdrawal(1), withdrawal(2)] });
  assert(native.validateBatch(encoded.data).valid);
  assert.strictEqual(encoded.txCount, 0);
  assert.strictEqual(encoded.withdrawalCount, 2);
});

run('25 rust codec encodes mixed batch', () => {
  const encoded = encodeBatch({ txs: [txHash(1), txHash(2)], withdrawals: [withdrawal(1)] });
  assert(native.validateBatch(encoded.data).valid);
});

run('26 rust codec rejects wrong transactions root', () => {
  assert.throws(() => encodeBatch({ txs: [txHash(1)], withdrawals: [], txRootOverride: txHash('wrong') }));
});

run('27 rust codec rejects wrong withdrawals root', () => {
  assert.throws(() => encodeBatch({ txs: [], withdrawals: [withdrawal(1)], wdRootOverride: txHash('wrong') }));
});

run('28 compression best roundtrips with selected algorithm', () => {
  const encoded = encodeBatch({ txs: Array.from({ length: 20 }, (_, i) => txHash(i)), withdrawals: [withdrawal(1)] });
  const compressed = native.compressBest(encoded.data);
  const decompressed = compressed.algorithm === 'brotli'
    ? native.decompressBrotli(compressed.data)
    : native.decompressZstd(compressed.data);
  assert(Buffer.from(decompressed).equals(Buffer.from(encoded.data)));
});

run('29 brotli compression roundtrips', () => {
  const payload = Buffer.from('teqoin-batch-wire-integrity'.repeat(20));
  const compressed = native.compressBrotli(payload);
  assert(Buffer.from(native.decompressBrotli(compressed.data)).equals(payload));
});

run('30 zstd compression roundtrips', () => {
  const payload = Buffer.from('teqoin-smart-batch-sizing'.repeat(20));
  const compressed = native.compressZstd(payload);
  assert(Buffer.from(native.decompressZstd(compressed.data)).equals(payload));
});

const failed = results.filter((result) => !result.ok);
if (failed.length > 0) {
  console.error(JSON.stringify({ ok: false, failed, results }, null, 2));
  process.exit(1);
}

console.log(JSON.stringify({
  ok: true,
  scenarios: results.length,
  passed: results.map((result) => result.name),
}, null, 2));
