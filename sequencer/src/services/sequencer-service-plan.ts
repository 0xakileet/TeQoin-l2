import type { Config } from '../types';

export interface SequencerServicePlan {
  deterministicL1Origin: boolean;
  legacyDepositListener: boolean;
  legacyDepositProcessor: boolean;
  legacyBatchSubmitter: boolean;
  candidateBatchSubmitter: boolean;
  legacyWithdrawalListener: boolean;
  legacyWithdrawalFinalizer: boolean;
}

/**
 * Defines the mutually exclusive service paths at the hard-fork boundary.
 * Keeping this pure makes the activation matrix independently testable before
 * any provider, signer, timer, or database connection is created.
 */
export function buildSequencerServicePlan(
  config: Pick<Config, 'l1Origin' | 'settlement'>,
): SequencerServicePlan {
  const engineOrigin = config.l1Origin.mode === 'engine';
  const candidateBlob = config.settlement.mode === 'candidate-v5-blob';

  if (candidateBlob && !engineOrigin) {
    throw new Error('Candidate Blob settlement requires deterministic Engine L1-origin mode');
  }

  return {
    deterministicL1Origin: config.l1Origin.mode !== 'legacy-eoa',
    legacyDepositListener: !engineOrigin,
    legacyDepositProcessor: !engineOrigin,
    legacyBatchSubmitter: !candidateBlob,
    candidateBatchSubmitter: config.settlement.mode !== 'legacy',
    // The candidate bridge proves and finalizes WithdrawalMessage V3 directly.
    // The legacy listener/finalizer use the old event and bytes32-only ABI and
    // must never be allowed to act on the fresh settlement epoch.
    legacyWithdrawalListener: !candidateBlob,
    legacyWithdrawalFinalizer: !candidateBlob,
  };
}
