#!/usr/bin/env node
const assert = require('assert');
const { ethers } = require('ethers');
const { MerkleTree } = require('merkletreejs');
const native = require('/data/TeQoin/teqoin-core');

const withdrawals = [
  {
    withdrawalId: '0x' + '11'.repeat(32),
    tokenAddress: '0x0000000000000000000000000000000000000000',
    recipient: '0x1111111111111111111111111111111111111111',
    amount: '1000000000000000000',
  },
  {
    withdrawalId: '0x' + '22'.repeat(32),
    tokenAddress: '0x2222222222222222222222222222222222222222',
    recipient: '0x3333333333333333333333333333333333333333',
    amount: '25000000',
  },
  {
    withdrawalId: '0x' + '33'.repeat(32),
    tokenAddress: '0x4444444444444444444444444444444444444444',
    recipient: '0x5555555555555555555555555555555555555555',
    amount: '999999999999999999999',
  },
];

function v3Leaf(w) {
  const encoded = ethers.solidityPacked(
    ['bytes32', 'address', 'address', 'uint256'],
    [w.withdrawalId, w.tokenAddress, w.recipient, w.amount]
  );
  return Buffer.from(ethers.keccak256(ethers.keccak256(encoded)).slice(2), 'hex');
}

function verifySortedProof(leafHex, proof, root) {
  let computed = leafHex;
  for (const sibling of proof) {
    const a = computed.toLowerCase();
    const b = sibling.toLowerCase();
    const [left, right] = Buffer.compare(Buffer.from(a.slice(2), 'hex'), Buffer.from(b.slice(2), 'hex')) <= 0
      ? [computed, sibling]
      : [sibling, computed];
    computed = ethers.keccak256(ethers.concat([left, right]));
  }
  return computed.toLowerCase() === root.toLowerCase();
}

const rustMerkle = native.buildTreeWithAllProofs(withdrawals);
const jsLeaves = withdrawals.map(v3Leaf);
const jsTree = new MerkleTree(jsLeaves, ethers.keccak256, { sortPairs: true });
assert.strictEqual(rustMerkle.root.toLowerCase(), jsTree.getHexRoot().toLowerCase(), 'Rust/JS V3 root mismatch');

for (let i = 0; i < withdrawals.length; i++) {
  const jsProof = jsTree.getHexProof(jsLeaves[i]).map((p) => p.toLowerCase());
  const rustProof = rustMerkle.proofs[i].proof.map((p) => p.toLowerCase());
  assert.deepStrictEqual(rustProof, jsProof, `proof mismatch at ${i}`);
  assert(verifySortedProof('0x' + jsLeaves[i].toString('hex'), rustProof, rustMerkle.root), `proof does not verify at ${i}`);
}

const txBuffers = [
  Buffer.from('aa'.repeat(32), 'hex'),
  Buffer.from('bb'.repeat(32), 'hex'),
];
const encoded = native.encodeBatch(
  {
    batchNumber: 12345,
    l2StartBlock: 1234401,
    l2EndBlock: 1234500,
    timestamp: 1770000000,
    preStateRoot: '0x' + 'aa'.repeat(32),
    postStateRoot: '0x' + 'bb'.repeat(32),
    withdrawalsRoot: rustMerkle.root,
  },
  txBuffers,
  withdrawals
);
const validation = native.validateBatch(encoded.data);
assert.strictEqual(validation.valid, true, `batch validation failed: ${validation.errors.join('; ')}`);
assert.strictEqual(encoded.withdrawalCount, withdrawals.length, 'encoded withdrawal count mismatch');
assert.strictEqual(encoded.txCount, txBuffers.length, 'encoded tx count mismatch');

const compressed = native.compressBest(encoded.data);
const decompressed = compressed.algorithm === 'zstd'
  ? native.decompressZstd(compressed.data)
  : native.decompressBrotli(compressed.data);
assert(Buffer.compare(Buffer.from(decompressed), Buffer.from(encoded.data)) === 0, 'compression roundtrip mismatch');

const bridgeInterface = new ethers.Interface([
  'event WithdrawalQueued(bytes32 indexed withdrawalId,address indexed token,address indexed to,uint256 amount,uint256 timestamp)',
  'event WithdrawalQueuedV3(bytes32 indexed withdrawalId,uint256 indexed batchNumber,address indexed token,address to,uint256 amount,uint256 challengeExpiry)',
  'event WithdrawalSkipped(bytes32 indexed withdrawalId,string reason)',
  'event WithdrawalBatchQueued(uint256 indexed batchNumber,uint256 attempted,uint256 succeeded)',
]);
const parsedQueued = bridgeInterface.parseLog(
  bridgeInterface.encodeEventLog(bridgeInterface.getEvent('WithdrawalQueued'), [
    withdrawals[0].withdrawalId,
    withdrawals[0].tokenAddress,
    withdrawals[0].recipient,
    withdrawals[0].amount,
    1770000001,
  ])
);
assert.strictEqual(parsedQueued.name, 'WithdrawalQueued');
const parsedSkipped = bridgeInterface.parseLog(
  bridgeInterface.encodeEventLog(bridgeInterface.getEvent('WithdrawalSkipped'), [withdrawals[1].withdrawalId, 'invalid proof'])
);
assert.strictEqual(parsedSkipped.name, 'WithdrawalSkipped');

console.log(JSON.stringify({
  ok: true,
  rustRoot: rustMerkle.root,
  leaves: rustMerkle.leafCount,
  encodedSize: encoded.size,
  encodedHash: encoded.hash,
  compression: {
    algorithm: compressed.algorithm,
    rawSize: compressed.rawSize,
    compressedSize: compressed.compressedSize,
    ratio: compressed.ratio,
  },
}, null, 2));
