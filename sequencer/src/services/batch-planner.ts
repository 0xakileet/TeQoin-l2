export interface BatchBoundaryCandidate {
  endBlock: bigint;
  txCount: number;
  txBytes: number;
  withdrawalCount: number;
  l1MaxFeePerGasWei?: bigint;
}

export interface SmartBatchPlannerInput {
  lastSubmittedBlock: bigint;
  currentBlock: bigint;
  batchSize: bigint;
  maxBlockStep: bigint;
  maxTxCount: number;
  maxEncodedBytes: number;
  maxDelayBlocks: bigint;
  urgentWithdrawalCount: number;
  urgentWithdrawalThreshold: number;
  cheapGasMaxFeeWei?: bigint;
  candidates: BatchBoundaryCandidate[];
}

export interface SmartBatchPlan {
  startBlock: bigint;
  endBlock: bigint;
  batchNumber: bigint;
  reason: string;
  txCount: number;
  txBytes: number;
  withdrawalCount: number;
  estimatedEncodedBytes: number;
}

export const BATCH_CODEC_HEADER_SIZE_BYTES = 165;
export const BATCH_CODEC_TX_LENGTH_PREFIX_BYTES = 4;
export const BATCH_CODEC_WITHDRAWAL_BYTES = 104;

export function estimateBatchWireBytes(
  txCount: number,
  txBytes: number,
  withdrawalCount: number
): number {
  return BATCH_CODEC_HEADER_SIZE_BYTES
    + (txCount * BATCH_CODEC_TX_LENGTH_PREFIX_BYTES)
    + txBytes
    + (withdrawalCount * BATCH_CODEC_WITHDRAWAL_BYTES);
}

export function chooseSmartBatchPlan(input: SmartBatchPlannerInput): SmartBatchPlan {
  if (input.batchSize <= 0n) {
    throw new Error('batchSize must be positive');
  }

  if (input.currentBlock <= input.lastSubmittedBlock) {
    throw new Error('currentBlock must be greater than lastSubmittedBlock');
  }

  const normalEnd = input.lastSubmittedBlock + input.batchSize;
  if (input.currentBlock < normalEnd) {
    throw new Error('not enough L2 blocks for the next batch boundary');
  }

  const maxStep = normalizeStep(input.maxBlockStep, input.batchSize);
  const availableStep = normalizeStep(input.currentBlock - input.lastSubmittedBlock, input.batchSize);
  const cappedStep = maxStep < availableStep ? maxStep : availableStep;
  const maxEnd = input.lastSubmittedBlock + (cappedStep > 0n ? cappedStep : input.batchSize);

  const candidates = input.candidates
    .filter((candidate) => candidate.endBlock >= normalEnd && candidate.endBlock <= maxEnd)
    .sort((a, b) => (a.endBlock < b.endBlock ? -1 : a.endBlock > b.endBlock ? 1 : 0));

  if (candidates.length === 0) {
    throw new Error('no usable batch boundary candidates');
  }

  const first = candidates[0];
  const forceNormalForUrgentWithdrawals =
    input.urgentWithdrawalThreshold > 0
    && input.urgentWithdrawalCount >= input.urgentWithdrawalThreshold;

  if (forceNormalForUrgentWithdrawals) {
    return toPlan(input, first, 'urgent-withdrawals');
  }

  let best = first;
  let reason = 'normal-boundary';

  for (const candidate of candidates) {
    const estimated = estimateBatchWireBytes(
      candidate.txCount,
      candidate.txBytes,
      candidate.withdrawalCount
    );

    const exceedsTxCount = candidate.txCount > input.maxTxCount;
    const exceedsBytes = estimated > input.maxEncodedBytes;
    if (exceedsTxCount || exceedsBytes) {
      return toPlan(input, best, exceedsTxCount ? 'max-tx-count' : 'max-wire-bytes');
    }

    best = candidate;
    reason = 'smart-extended';

    const delay = candidate.endBlock - input.lastSubmittedBlock;
    if (input.maxDelayBlocks > 0n && delay >= input.maxDelayBlocks) {
      return toPlan(input, candidate, 'max-delay');
    }

    if (
      input.cheapGasMaxFeeWei !== undefined
      && candidate.l1MaxFeePerGasWei !== undefined
      && candidate.l1MaxFeePerGasWei <= input.cheapGasMaxFeeWei
    ) {
      reason = 'cheap-gas-window';
      continue;
    }
  }

  return toPlan(input, best, reason);
}

function normalizeStep(step: bigint, batchSize: bigint): bigint {
  if (step < batchSize) {
    return batchSize;
  }
  return step - (step % batchSize);
}

function toPlan(
  input: SmartBatchPlannerInput,
  candidate: BatchBoundaryCandidate,
  reason: string
): SmartBatchPlan {
  return {
    startBlock: input.lastSubmittedBlock + 1n,
    endBlock: candidate.endBlock,
    batchNumber: candidate.endBlock / input.batchSize,
    reason,
    txCount: candidate.txCount,
    txBytes: candidate.txBytes,
    withdrawalCount: candidate.withdrawalCount,
    estimatedEncodedBytes: estimateBatchWireBytes(
      candidate.txCount,
      candidate.txBytes,
      candidate.withdrawalCount
    ),
  };
}
