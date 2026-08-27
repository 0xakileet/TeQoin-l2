import { statfsSync } from 'fs';
import config from '../config';
import { evaluateStorage, StorageDecision } from './retention-policy';

export function getStorageDecision(): StorageDecision {
  const stats = statfsSync(config.indexer.storagePath);
  const blockSize = Number(stats.bsize);

  return evaluateStorage(
    {
      totalBytes: Number(stats.blocks) * blockSize,
      availableBytes: Number(stats.bavail) * blockSize,
    },
    {
      maxUsedPercent: config.indexer.storageMaxUsedPercent,
      minFreeBytes: config.indexer.storageMinFreeBytes,
    }
  );
}
