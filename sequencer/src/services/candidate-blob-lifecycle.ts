import { BlobTxLifecycleState } from '../types';

const ALLOWED_TRANSITIONS: Readonly<Record<BlobTxLifecycleState, readonly BlobTxLifecycleState[]>> = {
  CREATED: ['CREATED', 'SIGNED', 'FAILED_RETRYABLE', 'FAILED_FATAL'],
  SIGNED: ['SIGNED', 'SENT', 'FAILED_RETRYABLE', 'FAILED_FATAL'],
  SENT: ['SENT', 'MINED', 'FAILED_RETRYABLE', 'FAILED_FATAL'],
  MINED: ['MINED', 'CONFIRMED', 'FAILED_RETRYABLE', 'FAILED_FATAL'],
  CONFIRMED: ['CONFIRMED', 'VERIFIED', 'FAILED_RETRYABLE', 'FAILED_FATAL'],
  VERIFIED: ['VERIFIED'],
  FAILED_RETRYABLE: ['FAILED_RETRYABLE', 'CREATED', 'FAILED_FATAL'],
  FAILED_FATAL: ['FAILED_FATAL'],
};

export function canBlobLifecycleTransition(
  current: BlobTxLifecycleState | null,
  next: BlobTxLifecycleState,
): boolean {
  return current === null
    ? next === 'CREATED'
    : ALLOWED_TRANSITIONS[current].includes(next);
}

export function assertBlobLifecycleTransition(
  current: BlobTxLifecycleState | null,
  next: BlobTxLifecycleState,
): void {
  if (current === null) {
    if (!canBlobLifecycleTransition(current, next)) {
      throw new Error(`Blob lifecycle must begin at CREATED, not ${next}`);
    }
    return;
  }
  if (!canBlobLifecycleTransition(current, next)) {
    throw new Error(`Invalid blob lifecycle transition ${current} -> ${next}`);
  }
}

export function isTerminalBlobLifecycleState(state: BlobTxLifecycleState): boolean {
  return state === 'VERIFIED' || state === 'FAILED_FATAL';
}

export function isBroadcastBlobLifecycleState(state: BlobTxLifecycleState): boolean {
  return state === 'SENT' || state === 'MINED' || state === 'CONFIRMED';
}

export function allBlobLifecycleStates(): BlobTxLifecycleState[] {
  return [
    'CREATED',
    'SIGNED',
    'SENT',
    'MINED',
    'CONFIRMED',
    'VERIFIED',
    'FAILED_RETRYABLE',
    'FAILED_FATAL',
  ];
}
