import config from '../../config';
import { query } from '../connection';
import { setState } from './state';
import { getRetentionCutoff } from '../../indexer/retention-policy';

interface DeletedRows {
  deleted: string;
}

export interface RetentionResult {
  cutoffBlock: bigint;
  deletedLogs: number;
  complete: boolean;
}

async function deleteLogBatch(cutoffBlock: bigint): Promise<number> {
  const rows = await query<DeletedRows>(
    `
      WITH doomed AS (
        SELECT ctid
        FROM logs
        WHERE block_number < $1
        ORDER BY block_number, transaction_hash, log_index
        LIMIT $2
      ), deleted AS (
        DELETE FROM logs target
        USING doomed
        WHERE target.ctid = doomed.ctid
        RETURNING 1
      )
      SELECT COUNT(*)::text AS deleted FROM deleted
    `,
    [cutoffBlock.toString(), config.indexer.retentionDeleteBatchRows]
  );

  return Number.parseInt(rows[0]?.deleted || '0', 10);
}

export async function pruneRetainedLogs(headBlock: bigint): Promise<RetentionResult | null> {
  const cutoffBlock = getRetentionCutoff(headBlock, config.indexer.logRetentionBlocks);
  if (cutoffBlock === null) return null;

  let deletedLogs = 0;
  let complete = false;

  for (let batch = 0; batch < config.indexer.retentionMaxBatchesPerRun; batch += 1) {
    const deleted = await deleteLogBatch(cutoffBlock);
    deletedLogs += deleted;

    if (deleted < config.indexer.retentionDeleteBatchRows) {
      complete = true;
      break;
    }
  }

  await Promise.all([
    setState('log_retention_cutoff_block', cutoffBlock.toString()),
    setState('log_retention_last_head', headBlock.toString()),
    setState('log_retention_last_deleted', deletedLogs.toString()),
    setState('log_retention_last_complete', complete ? 'true' : 'false'),
  ]);

  return { cutoffBlock, deletedLogs, complete };
}
