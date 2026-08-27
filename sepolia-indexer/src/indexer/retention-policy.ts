export interface StorageSnapshot {
  totalBytes: number;
  availableBytes: number;
}

export interface StorageThresholds {
  maxUsedPercent: number;
  minFreeBytes: number;
}

export interface StorageDecision {
  healthy: boolean;
  usedPercent: number;
  reason: string | null;
}

export function getRetentionCutoff(headBlock: bigint, retentionBlocks: number): bigint | null {
  if (!Number.isSafeInteger(retentionBlocks) || retentionBlocks <= 0) return null;

  const retained = BigInt(retentionBlocks);
  return headBlock >= retained ? headBlock - retained + 1n : 0n;
}

export function shouldRunRetention(
  headBlock: bigint,
  lastRunBlock: bigint | null,
  runEveryBlocks: number
): boolean {
  if (!Number.isSafeInteger(runEveryBlocks) || runEveryBlocks <= 0) return false;
  if (lastRunBlock === null) return true;
  return headBlock >= lastRunBlock + BigInt(runEveryBlocks);
}

export function evaluateStorage(
  snapshot: StorageSnapshot,
  thresholds: StorageThresholds
): StorageDecision {
  if (snapshot.totalBytes <= 0 || snapshot.availableBytes < 0) {
    return { healthy: false, usedPercent: 100, reason: 'invalid filesystem statistics' };
  }

  const usedPercent = ((snapshot.totalBytes - snapshot.availableBytes) / snapshot.totalBytes) * 100;

  if (thresholds.maxUsedPercent > 0 && usedPercent >= thresholds.maxUsedPercent) {
    return {
      healthy: false,
      usedPercent,
      reason: `disk usage ${usedPercent.toFixed(2)}% reached ${thresholds.maxUsedPercent}% limit`,
    };
  }

  if (thresholds.minFreeBytes > 0 && snapshot.availableBytes < thresholds.minFreeBytes) {
    return {
      healthy: false,
      usedPercent,
      reason: `free bytes ${snapshot.availableBytes} fell below ${thresholds.minFreeBytes}`,
    };
  }

  return { healthy: true, usedPercent, reason: null };
}
