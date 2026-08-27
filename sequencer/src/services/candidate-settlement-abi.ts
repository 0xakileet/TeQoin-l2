export const CANDIDATE_BATCH_RECORD_TUPLE = [
  'bytes32 headerHash',
  'bytes32 postStateRoot',
  'bytes32 transactionsRoot',
  'bytes32 withdrawalsRoot',
  'bytes32 executionTraceRoot',
  'bytes32 daCommitment',
  'bytes32 compressedDataHash',
  'bytes32 uncompressedDataHash',
  'bytes32 configHash',
  'bytes32 l1OriginHash',
  'uint256 transactionCount',
  'uint256 withdrawalCount',
  'uint256 traceLength',
  'uint256 forcedTransactionsConsumed',
  'uint256 l2StartBlock',
  'uint256 l2EndBlock',
  'uint256 l1OriginNumber',
  'uint256 configVersion',
  'uint256 compressedByteSize',
  'uint256 uncompressedByteSize',
  'uint64 submittedAt',
  'uint64 challengeDeadline',
  'address proposer',
  'uint32 codecVersion',
  'uint32 compressionVersion',
  'uint8 daMode',
  'uint8 daBlobCount',
  'uint8 status',
  'uint256 forcedQueueStart',
  'bytes32 forcedTransactionsRoot',
  'uint256 forcedTransactionCount',
  'bytes32 l2EndBlockHash',
  'bytes32 l2MessagePasserStorageRoot',
].join(',');

export const CANDIDATE_SEQUENCER_ABI = [
  'function latestBatchState() view returns (uint256 latestBatch,uint256 latestL2Block,uint256 latestFinalized,uint256 firstInvalid)',
  `function batchRecord(uint256 batchNumber) view returns ((${CANDIDATE_BATCH_RECORD_TUPLE}))`,
  'function isProposer(address account) view returns (bool)',
];

/**
 * Ethers v6 returns a single tuple output directly. Some mocks and low-level
 * decoders retain the outer result array. Accept those two shapes only and
 * reject strings/arrays that could otherwise silently shift every field.
 */
export function unwrapCandidateBatchRecordResult(value: any): any {
  if (isBatchRecordTuple(value)) return value;
  if (isBatchRecordTuple(value?.[0])) return value[0];
  throw new Error('Candidate batchRecord returned an unsupported ABI result shape');
}

function isBatchRecordTuple(value: any): boolean {
  return Boolean(
    value
    && typeof value === 'object'
    && typeof value.headerHash === 'string'
    && typeof value.postStateRoot === 'string'
    && value.length >= 33,
  );
}
