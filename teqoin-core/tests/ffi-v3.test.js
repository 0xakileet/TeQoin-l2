'use strict'

const assert = require('node:assert/strict')
const native = require('..')

const repeatedHex = (byte, length) => `0x${byte.toString(16).padStart(2, '0').repeat(length)}`

const validBatch = () => ({
  l2ChainId: '420420',
  l1ChainId: '11155111',
  settlementContract: repeatedHex(0x11, 20),
  batchNumber: '9',
  l2StartBlock: '100',
  l2EndBlock: '100',
  l1OriginNumber: '50',
  l1OriginHash: repeatedHex(0x21, 32),
  configVersion: '2',
  configHash: repeatedHex(0x22, 32),
  forcedQueueStart: '7',
  forcedQueueEnd: '7',
  agreedParentBlockHash: repeatedHex(0x23, 32),
  agreedPreStateRoot: repeatedHex(0x24, 32),
  claimedPostStateRoot: repeatedHex(0x25, 32),
  blocks: [{
    number: '100',
    parentHash: repeatedHex(0x23, 32),
    claimedBlockHash: repeatedHex(0x26, 32),
    l1OriginNumber: '50',
    l1OriginHash: repeatedHex(0x21, 32),
    timestamp: '1700000000',
    coinbase: repeatedHex(0x12, 20),
    gasLimit: '30000000',
    claimedGasUsed: '21000',
    baseFeePerGas: '1000000000',
    prevRandao: repeatedHex(0x27, 32),
    extraData: '0x7465716f696e',
    parentBeaconBlockRoot: repeatedHex(0x28, 32),
    claimedTransactionsRoot: repeatedHex(0x29, 32),
    claimedReceiptsRoot: repeatedHex(0x2a, 32),
    claimedLogsBloomHash: repeatedHex(0x2b, 32),
    claimedPostStateRoot: repeatedHex(0x25, 32),
    transactions: [{ kind: 'user', encoded: '0x02c0' }],
    deposits: [],
    forcedCalls: [],
    withdrawals: [],
  }],
})

const encoded = native.encodeFaultProofBatchV3Json(JSON.stringify(validBatch()))
assert.equal(encoded.summary.codecVersion, 3)
assert.equal(encoded.summary.derivationVersion, 1)
assert.equal(encoded.summary.batchNumber, '9')
assert.equal(encoded.summary.transactionCount, 1)
assert.equal(encoded.summary.withdrawalCount, 0)
assert.equal(encoded.summary.forcedTransactionCount, 0)
assert.equal(encoded.summary.terminalBlockHash, repeatedHex(0x26, 32))
assert.equal(native.validateFaultProofBatchV3(encoded.data).valid, true)

const decoded = native.decodeFaultProofBatchV3Summary(encoded.data)
assert.equal(decoded.hash, encoded.summary.hash)
assert.equal(decoded.transactionsRoot, encoded.summary.transactionsRoot)

const unknownField = validBatch()
unknownField.unexpected = true
assert.throws(
  () => native.encodeFaultProofBatchV3Json(JSON.stringify(unknownField)),
  /unknown field|invalid Codec V3 JSON/i,
)

const malformed = native.validateFaultProofBatchV3(Buffer.from([0x54, 0x51, 0x46]))
assert.equal(malformed.valid, false)
assert.equal(malformed.errors.length, 1)

console.log(JSON.stringify({
  ok: true,
  codecVersion: encoded.summary.codecVersion,
  hash: encoded.summary.hash,
  transactionsRoot: encoded.summary.transactionsRoot,
  encodedSize: encoded.summary.size,
}, null, 2))
