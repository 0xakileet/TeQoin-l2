import { getPool, query } from './connection';
import { Deposit, Withdrawal, Batch, BatchArtifact, SequencerStats } from '../types';
import { logger } from '../utils/logger';

// ═══════════════════════════════════════════════════════
// DEPOSIT MODELS
// ═══════════════════════════════════════════════════════

export async function saveDeposit(deposit: Deposit): Promise<void> {
  const text = `
    INSERT INTO deposits (deposit_id, token_address, recipient, amount, l1_block_number, l1_tx_hash)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (deposit_id) DO NOTHING
  `;

  const values = [
    deposit.depositId,
    deposit.tokenAddress,
    deposit.recipient,
    deposit.amount,
    deposit.l1BlockNumber.toString(),
    deposit.l1TxHash,
  ];

  await query(text, values);
  logger.debug('Deposit saved to database', { depositId: deposit.depositId });
}

export async function getPendingDeposits(limit: number = 10, backlogSlots: number = 0): Promise<Deposit[]> {
  const normalizedLimit = Math.max(1, limit);
  const normalizedBacklogSlots = Math.max(0, Math.min(backlogSlots, normalizedLimit));

  if (normalizedBacklogSlots === 0) {
    const text = `
      SELECT * FROM deposits
      WHERE processed = FALSE
      ORDER BY l1_block_number DESC, created_at DESC
      LIMIT $1
    `;

    const result = await query(text, [normalizedLimit]);
    return result.rows.map(rowToDeposit);
  }

  const liveSlots = Math.max(1, normalizedLimit - normalizedBacklogSlots);
  const text = `
    WITH newest AS (
      SELECT * FROM deposits
      WHERE processed = FALSE
      ORDER BY l1_block_number DESC, created_at DESC
      LIMIT $1
    ),
    oldest AS (
      SELECT * FROM deposits
      WHERE processed = FALSE
      ORDER BY l1_block_number ASC, created_at ASC
      LIMIT $2
    ),
    combined AS (
      SELECT *, 0 AS lane FROM newest
      UNION ALL
      SELECT *, 1 AS lane FROM oldest
    ),
    deduped AS (
      SELECT DISTINCT ON (deposit_id) *
      FROM combined
      ORDER BY deposit_id, lane
    )
    SELECT id, deposit_id, token_address, recipient, amount, l1_block_number, l1_tx_hash,
           processed, l2_tx_hash, created_at, processed_at
    FROM deduped
    ORDER BY lane ASC, l1_block_number DESC, created_at DESC
    LIMIT $3
  `;

  const result = await query(text, [liveSlots, normalizedBacklogSlots, normalizedLimit]);
  return result.rows.map(rowToDeposit);
}

export async function markDepositProcessed(depositId: string, l2TxHash?: string): Promise<void> {
  const hasTxHash = Boolean(l2TxHash);
  const text = hasTxHash
    ? `
        UPDATE deposits
        SET processed = TRUE, l2_tx_hash = $1, processed_at = NOW()
        WHERE deposit_id = $2
      `
    : `
        UPDATE deposits
        SET processed = TRUE, processed_at = NOW()
        WHERE deposit_id = $1
      `;

  const values = hasTxHash ? [l2TxHash, depositId] : [depositId];

  await query(text, values);
  logger.debug('Deposit marked as processed', { depositId, l2TxHash: l2TxHash || null });
}

export async function getDepositById(depositId: string): Promise<Deposit | null> {
  const text = `SELECT * FROM deposits WHERE deposit_id = $1`;
  const result = await query(text, [depositId]);

  if (result.rows.length === 0) {
    return null;
  }

  return rowToDeposit(result.rows[0]);
}

export async function getLastDepositBlock(): Promise<bigint> {
  const text = `SELECT COALESCE(MAX(l1_block_number), 0) AS max_block FROM deposits`;
  const result = await query(text, []);
  const value = result.rows[0]?.max_block ?? 0;
  return BigInt(value);
}

// ═══════════════════════════════════════════════════════
// WITHDRAWAL MODELS
// ═══════════════════════════════════════════════════════

export async function saveWithdrawal(withdrawal: Withdrawal): Promise<void> {
  const text = `
    INSERT INTO withdrawals (
      withdrawal_id,
      token_address,
      sender,
      recipient,
      amount,
      l2_block_number,
      l2_tx_hash,
      quarantined,
      quarantine_reason,
      quarantined_at
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CASE WHEN $8 THEN NOW() ELSE NULL END)
    ON CONFLICT (withdrawal_id) DO NOTHING
  `;

  const values = [
    withdrawal.withdrawalId,
    withdrawal.tokenAddress,
    withdrawal.sender,
    withdrawal.recipient,
    withdrawal.amount,
    withdrawal.l2BlockNumber.toString(),
    withdrawal.l2TxHash,
    withdrawal.quarantined ?? false,
    withdrawal.quarantineReason ?? null,
  ];

  await query(text, values);
  logger.debug('Withdrawal saved to database', { withdrawalId: withdrawal.withdrawalId });
}

export async function getPendingWithdrawals(limit: number = 100): Promise<Withdrawal[]> {
  const text = `
    SELECT * FROM withdrawals
    WHERE queued = FALSE
      AND quarantined = FALSE
    ORDER BY l2_block_number ASC
    LIMIT $1
  `;

  const result = await query(text, [limit]);
  return result.rows.map(rowToWithdrawal);
}


export async function getWithdrawalsInRange(
  startBlock: bigint,
  endBlock: bigint
): Promise<Withdrawal[]> {
  const text = `
    SELECT * FROM withdrawals
    WHERE l2_block_number >= $1
      AND l2_block_number <= $2
      AND queued = false
      AND quarantined = false
    ORDER BY l2_block_number ASC
  `;

  const result = await query(text, [startBlock.toString(), endBlock.toString()]);
  return result.rows.map(rowToWithdrawal);
}

export async function getUnqueuedWithdrawalsUpToBlock(
  endBlock: bigint,
  limit: number = 5000,
  backlogSlots: number = 500,
  priorityWithdrawalIds: string[] = []
): Promise<Withdrawal[]> {
  const normalizedLimit = Math.max(1, limit);
  const normalizedBacklogSlots = Math.max(0, Math.min(backlogSlots, normalizedLimit));
  const liveSlots = Math.max(1, normalizedLimit - normalizedBacklogSlots);

  const text = `
    WITH priority AS (
      SELECT *, -1 AS lane
      FROM withdrawals
      WHERE withdrawal_id = ANY($5)
        AND l2_block_number <= $1
        AND queued = false
        AND quarantined = false
    ),
    newest AS (
      SELECT *, 0 AS lane
      FROM withdrawals
      WHERE l2_block_number <= $1
        AND queued = false
        AND quarantined = false
      ORDER BY l2_block_number DESC, created_at DESC
      LIMIT $2
    ),
    oldest AS (
      SELECT *, 1 AS lane
      FROM withdrawals
      WHERE l2_block_number <= $1
        AND queued = false
        AND quarantined = false
      ORDER BY l2_block_number ASC, created_at ASC
      LIMIT $3
    ),
    combined AS (
      SELECT * FROM priority
      UNION ALL
      SELECT * FROM newest
      UNION ALL
      SELECT * FROM oldest
    ),
    deduped AS (
      SELECT DISTINCT ON (withdrawal_id) *
      FROM combined
      ORDER BY withdrawal_id, lane
    )
    SELECT id, withdrawal_id, token_address, sender, recipient, amount, l2_block_number,
           l2_tx_hash, queued, finalized, l1_tx_hash, created_at, queued_at,
           finalized_at, finalization_tx_hash, quarantined, quarantine_reason, quarantined_at
    FROM deduped
    ORDER BY lane ASC, l2_block_number DESC, created_at DESC
    LIMIT $4
  `;

  const result = await query(text, [
    endBlock.toString(),
    liveSlots,
    normalizedBacklogSlots,
    normalizedLimit,
    priorityWithdrawalIds,
  ]);
  return result.rows.map(rowToWithdrawal);
}

export async function getQueuedUnfinalizedWithdrawals(limit: number = 25): Promise<Withdrawal[]> {
  const text = `
    SELECT * FROM withdrawals
    WHERE queued = TRUE
      AND finalized = FALSE
    ORDER BY queued_at ASC NULLS LAST, l2_block_number ASC
    LIMIT $1
  `;

  const result = await query(text, [limit]);
  return result.rows.map(rowToWithdrawal);
}

export async function markWithdrawalQueued(
  withdrawalId: string,
  l1TxHash?: string,
  queuedAt?: Date
): Promise<void> {
  const text = `
    UPDATE withdrawals
    SET queued = TRUE,
        queued_at = COALESCE($3, NOW()),
        l1_tx_hash = COALESCE(NULLIF($2, ''), l1_tx_hash)
    WHERE withdrawal_id = $1
  `;

  const values = [withdrawalId, l1TxHash ?? '', queuedAt ?? null];

  await query(text, values);
  logger.debug('Withdrawal marked as queued', {
    withdrawalId,
    l1TxHash: l1TxHash ?? null,
    queuedAt: queuedAt ?? null,
  });
}

export async function markWithdrawalFinalized(
  withdrawalId: string,
  finalizationTxHash?: string,
  finalizedAt?: Date
): Promise<void> {
  const text = `
    UPDATE withdrawals
    SET finalized = TRUE,
        finalized_at = COALESCE($3, NOW()),
        finalization_tx_hash = COALESCE(NULLIF($2, ''), finalization_tx_hash)
    WHERE withdrawal_id = $1
  `;

  await query(text, [withdrawalId, finalizationTxHash ?? '', finalizedAt ?? null]);
  logger.debug('Withdrawal marked as finalized', {
    withdrawalId,
    finalizationTxHash: finalizationTxHash ?? null,
    finalizedAt: finalizedAt ?? null,
  });
}

export async function quarantineWithdrawalsBySender(
  sender: string,
  reason: string
): Promise<number> {
  const text = `
    UPDATE withdrawals
    SET quarantined = TRUE,
        quarantine_reason = $2,
        quarantined_at = NOW()
    WHERE LOWER(sender) = LOWER($1)
      AND queued = FALSE
      AND finalized = FALSE
      AND quarantined = FALSE
  `;

  const result = await query(text, [sender, reason]);
  logger.info('Quarantined withdrawals by sender', {
    sender,
    reason,
    affectedRows: result.rowCount ?? 0,
  });
  return result.rowCount ?? 0;
}

// ═══════════════════════════════════════════════════════
// BATCH MODELS
// ═══════════════════════════════════════════════════════

export async function saveBatch(batch: Batch): Promise<void> {
  const text = `
    INSERT INTO batches (
      batch_number,
      l2_start_block,
      l2_end_block,
      state_root,
      pre_state_root,
      post_state_root,
      transactions_root,
      withdrawals_root,
      wire_hash,
      wire_size
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    ON CONFLICT (batch_number) DO NOTHING
  `;

  const values = [
    batch.batchNumber.toString(),
    batch.l2StartBlock.toString(),
    batch.l2EndBlock.toString(),
    batch.stateRoot,
    batch.preStateRoot || null,
    batch.postStateRoot || null,
    batch.transactionsRoot,
    batch.withdrawalsRoot || null,
    batch.wireHash || null,
    batch.wireSize ?? null,
  ];

  await query(text, values);
  logger.debug('Batch saved to database', { batchNumber: batch.batchNumber.toString() });
}


export async function saveBatchArtifact(artifact: BatchArtifact): Promise<void> {
  const text = `
    INSERT INTO batch_artifacts (
      batch_number,
      wire_hash,
      wire_size,
      codec_version,
      codec_source,
      raw_data,
      compression_algorithm,
      compressed_data,
      compressed_size,
      compression_ratio
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    ON CONFLICT (batch_number) DO UPDATE SET
      wire_hash = EXCLUDED.wire_hash,
      wire_size = EXCLUDED.wire_size,
      codec_version = EXCLUDED.codec_version,
      codec_source = EXCLUDED.codec_source,
      raw_data = EXCLUDED.raw_data,
      compression_algorithm = EXCLUDED.compression_algorithm,
      compressed_data = EXCLUDED.compressed_data,
      compressed_size = EXCLUDED.compressed_size,
      compression_ratio = EXCLUDED.compression_ratio
  `;

  await query(text, [
    artifact.batchNumber.toString(),
    artifact.wireHash,
    artifact.wireSize,
    artifact.codecVersion,
    artifact.codecSource,
    artifact.rawData,
    artifact.compressionAlgorithm || null,
    artifact.compressedData || null,
    artifact.compressedSize ?? null,
    artifact.compressionRatio ?? null,
  ]);

  logger.debug('Batch artifact saved to database', {
    batchNumber: artifact.batchNumber.toString(),
    wireHash: artifact.wireHash,
    wireSize: artifact.wireSize,
    compressionAlgorithm: artifact.compressionAlgorithm || null,
  });
}

export async function getBatchArtifact(batchNumber: bigint): Promise<BatchArtifact | null> {
  const result = await query(
    `SELECT * FROM batch_artifacts WHERE batch_number = $1`,
    [batchNumber.toString()]
  );

  if (result.rows.length === 0) return null;
  const row = result.rows[0];
  return {
    batchNumber: BigInt(row.batch_number),
    wireHash: row.wire_hash,
    wireSize: Number(row.wire_size),
    codecVersion: Number(row.codec_version),
    codecSource: row.codec_source,
    rawData: row.raw_data,
    compressionAlgorithm: row.compression_algorithm,
    compressedData: row.compressed_data,
    compressedSize: row.compressed_size === null ? null : Number(row.compressed_size),
    compressionRatio: row.compression_ratio === null ? null : Number(row.compression_ratio),
    createdAt: row.created_at,
  };
}

export async function markBatchSubmitted(batchNumber: bigint, l1TxHash?: string): Promise<void> {
  const hasTxHash = Boolean(l1TxHash);
  const text = hasTxHash
    ? `
        UPDATE batches
        SET submitted = TRUE, l1_tx_hash = $1, submitted_at = NOW()
        WHERE batch_number = $2
      `
    : `
        UPDATE batches
        SET submitted = TRUE, submitted_at = NOW()
        WHERE batch_number = $1
      `;

  const values = hasTxHash
    ? [l1TxHash, batchNumber.toString()]
    : [batchNumber.toString()];

  await query(text, values);
  logger.debug('Batch marked as submitted', {
    batchNumber: batchNumber.toString(),
    l1TxHash: l1TxHash || null,
  });
}

export async function getLastBatchNumber(): Promise<bigint> {
  const text = `SELECT MAX(batch_number) as max_batch FROM batches`;
  const result = await query(text);

  if (result.rows[0].max_batch === null) {
    return 0n;
  }

  return BigInt(result.rows[0].max_batch);
}

export async function getLastSubmittedBlock(): Promise<bigint> {
  const text = `
    SELECT l2_end_block FROM batches
    WHERE submitted = TRUE
    ORDER BY batch_number DESC
    LIMIT 1
  `;

  const result = await query(text);

  if (result.rows.length === 0) {
    return 0n;
  }

  return BigInt(result.rows[0].l2_end_block);
}

export async function getSubmittedBatchesMissingTxHash(limit: number = 25): Promise<Array<{
  batchNumber: bigint;
  l2EndBlock: bigint;
}>> {
  const text = `
    SELECT batch_number, l2_end_block
    FROM batches
    WHERE submitted = TRUE
      AND (l1_tx_hash IS NULL OR l1_tx_hash = '')
    ORDER BY batch_number DESC
    LIMIT $1
  `;

  const result = await query(text, [limit]);
  return result.rows.map((row: any) => ({
    batchNumber: BigInt(row.batch_number),
    l2EndBlock: BigInt(row.l2_end_block),
  }));
}

export async function saveBatchWithdrawalSnapshot(
  batchNumber: bigint,
  withdrawals: Withdrawal[]
): Promise<void> {
  const pool = getPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM batch_withdrawals WHERE batch_number = $1', [
      batchNumber.toString(),
    ]);

    const chunkSize = 1000;
    for (let offset = 0; offset < withdrawals.length; offset += chunkSize) {
      const chunk = withdrawals.slice(offset, offset + chunkSize);
      if (chunk.length === 0) {
        continue;
      }

      const values: string[] = [];
      const params: string[] = [];
      chunk.forEach((withdrawal, index) => {
        const base = index * 3;
        values.push(`($${base + 1}, $${base + 2}, $${base + 3})`);
        params.push(batchNumber.toString(), withdrawal.withdrawalId, String(offset + index));
      });

      await client.query(
        `
          INSERT INTO batch_withdrawals (batch_number, withdrawal_id, position)
          VALUES ${values.join(', ')}
          ON CONFLICT (batch_number, withdrawal_id)
          DO UPDATE SET position = EXCLUDED.position
        `,
        params
      );
    }

    await client.query('COMMIT');
    logger.debug('Batch withdrawal snapshot saved', {
      batchNumber: batchNumber.toString(),
      withdrawals: withdrawals.length,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    logger.error('Failed to save batch withdrawal snapshot', {
      batchNumber: batchNumber.toString(),
      error,
    });
    throw error;
  } finally {
    client.release();
  }
}

export async function getBatchWithdrawalSnapshot(batchNumber: bigint): Promise<Withdrawal[]> {
  const text = `
    SELECT w.*
    FROM batch_withdrawals bw
    JOIN withdrawals w ON w.withdrawal_id = bw.withdrawal_id
    WHERE bw.batch_number = $1
    ORDER BY bw.position ASC
  `;

  const result = await query(text, [batchNumber.toString()]);
  return result.rows.map(rowToWithdrawal);
}

export async function getUnqueuedBatchWithdrawalSnapshot(batchNumber: bigint): Promise<Withdrawal[]> {
  const text = `
    SELECT w.*
    FROM batch_withdrawals bw
    JOIN withdrawals w ON w.withdrawal_id = bw.withdrawal_id
    WHERE bw.batch_number = $1
      AND w.queued = FALSE
      AND w.quarantined = FALSE
    ORDER BY bw.position ASC
  `;

  const result = await query(text, [batchNumber.toString()]);
  return result.rows.map(rowToWithdrawal);
}

// ═══════════════════════════════════════════════════════
// SEQUENCER STATE
// ═══════════════════════════════════════════════════════

export async function getState(key: string): Promise<string | null> {
  const text = `SELECT value FROM sequencer_state WHERE key = $1`;
  const result = await query(text, [key]);

  if (result.rows.length === 0) {
    return null;
  }

  return result.rows[0].value;
}

export async function setState(key: string, value: string): Promise<void> {
  const text = `
    INSERT INTO sequencer_state (key, value, updated_at)
    VALUES ($1, $2, NOW())
    ON CONFLICT (key)
    DO UPDATE SET value = $2, updated_at = NOW()
  `;

  await query(text, [key, value]);
}

// ═══════════════════════════════════════════════════════
// STATISTICS
// ═══════════════════════════════════════════════════════

export async function getStats(): Promise<SequencerStats> {
  const depositsResult = await query('SELECT COUNT(*) as count FROM deposits WHERE processed = TRUE');
  const withdrawalsResult = await query('SELECT COUNT(*) as count FROM withdrawals WHERE queued = TRUE');
  const batchesResult = await query('SELECT COUNT(*) as count FROM batches WHERE submitted = TRUE');
  const lastBatchBlock = await getLastSubmittedBlock();

  return {
    depositsProcessed: parseInt(depositsResult.rows[0].count),
    withdrawalsQueued: parseInt(withdrawalsResult.rows[0].count),
    batchesSubmitted: parseInt(batchesResult.rows[0].count),
    lastBatchBlock,
  };
}

// ═══════════════════════════════════════════════════════
// HELPER FUNCTIONS
// ═══════════════════════════════════════════════════════

function rowToDeposit(row: any): Deposit {
  return {
    id: row.id,
    depositId: row.deposit_id,
    tokenAddress: row.token_address,
    recipient: row.recipient,
    amount: row.amount,
    l1BlockNumber: BigInt(row.l1_block_number),
    l1TxHash: row.l1_tx_hash,
    processed: row.processed,
    l2TxHash: row.l2_tx_hash,
    createdAt: row.created_at,
    processedAt: row.processed_at,
  };
}

function rowToWithdrawal(row: any): Withdrawal {
  return {
    id: row.id,
    withdrawalId: row.withdrawal_id,
    tokenAddress: row.token_address,
    sender: row.sender,
    recipient: row.recipient,
    amount: row.amount,
    l2BlockNumber: BigInt(row.l2_block_number),
    l2TxHash: row.l2_tx_hash,
    queued: row.queued,
    finalized: row.finalized,
    quarantined: row.quarantined,
    quarantineReason: row.quarantine_reason,
    l1TxHash: row.l1_tx_hash,
    finalizationTxHash: row.finalization_tx_hash,
    createdAt: row.created_at,
    queuedAt: row.queued_at,
    finalizedAt: row.finalized_at,
    quarantinedAt: row.quarantined_at,
  };
}

export default {
  saveDeposit,
  getPendingDeposits,
  markDepositProcessed,
  getDepositById,
  getLastDepositBlock,
  saveWithdrawal,
  getPendingWithdrawals,
  getWithdrawalsInRange,
  getQueuedUnfinalizedWithdrawals,
  markWithdrawalQueued,
  markWithdrawalFinalized,
  quarantineWithdrawalsBySender,
  saveBatch,
  markBatchSubmitted,
  getLastBatchNumber,
  getLastSubmittedBlock,
  saveBatchWithdrawalSnapshot,
  getBatchWithdrawalSnapshot,
  getUnqueuedBatchWithdrawalSnapshot,
  getState,
  setState,
  getStats,
};

// ═══════════════════════════════════════════════════════
// BLOB DA TX LIFECYCLE MODELS
// ═══════════════════════════════════════════════════════

type BlobTxStateInput = {
  batchNumber: bigint;
  state: string;
  signerAddress?: string | null;
  nonce?: bigint | number | null;
  txHash?: string | null;
  replacementTxHash?: string | null;
  blobVersionedHashes?: string[] | null;
  daCommitment?: string | null;
  daDataHash?: string | null;
  daByteSize?: number | null;
  attempts?: number;
  failureReason?: string | null;
  l1BlockNumber?: bigint | number | null;
  confirmations?: number | null;
};

export async function upsertBlobTxLifecycle(state: BlobTxStateInput): Promise<void> {
  const text = `
    INSERT INTO blob_tx_lifecycle (
      batch_number,
      state,
      signer_address,
      nonce,
      tx_hash,
      replacement_tx_hash,
      blob_versioned_hashes,
      da_commitment,
      da_data_hash,
      da_byte_size,
      attempts,
      failure_reason,
      l1_block_number,
      confirmations
    )
    VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13,$14)
    ON CONFLICT (batch_number) DO UPDATE SET
      state = EXCLUDED.state,
      signer_address = COALESCE(EXCLUDED.signer_address, blob_tx_lifecycle.signer_address),
      nonce = COALESCE(EXCLUDED.nonce, blob_tx_lifecycle.nonce),
      tx_hash = COALESCE(EXCLUDED.tx_hash, blob_tx_lifecycle.tx_hash),
      replacement_tx_hash = COALESCE(EXCLUDED.replacement_tx_hash, blob_tx_lifecycle.replacement_tx_hash),
      blob_versioned_hashes = COALESCE(EXCLUDED.blob_versioned_hashes, blob_tx_lifecycle.blob_versioned_hashes),
      da_commitment = COALESCE(EXCLUDED.da_commitment, blob_tx_lifecycle.da_commitment),
      da_data_hash = COALESCE(EXCLUDED.da_data_hash, blob_tx_lifecycle.da_data_hash),
      da_byte_size = COALESCE(EXCLUDED.da_byte_size, blob_tx_lifecycle.da_byte_size),
      attempts = GREATEST(blob_tx_lifecycle.attempts, EXCLUDED.attempts),
      failure_reason = EXCLUDED.failure_reason,
      l1_block_number = COALESCE(EXCLUDED.l1_block_number, blob_tx_lifecycle.l1_block_number),
      confirmations = COALESCE(EXCLUDED.confirmations, blob_tx_lifecycle.confirmations),
      updated_at = NOW()
  `;

  await query(text, [
    state.batchNumber.toString(),
    state.state,
    state.signerAddress || null,
    state.nonce === undefined || state.nonce === null ? null : state.nonce.toString(),
    state.txHash || null,
    state.replacementTxHash || null,
    state.blobVersionedHashes ? JSON.stringify(state.blobVersionedHashes) : null,
    state.daCommitment || null,
    state.daDataHash || null,
    state.daByteSize ?? null,
    state.attempts ?? 0,
    state.failureReason || null,
    state.l1BlockNumber === undefined || state.l1BlockNumber === null ? null : state.l1BlockNumber.toString(),
    state.confirmations ?? null,
  ]);
}

export async function getBlobTxLifecycleSummary(): Promise<Array<{ state: string; count: number }>> {
  const result = await query(
    `SELECT state, COUNT(*)::int AS count FROM blob_tx_lifecycle GROUP BY state ORDER BY state`,
    []
  );
  return result.rows.map((row: any) => ({ state: row.state, count: Number(row.count) }));
}

export async function getRetryableBlobTxLifecycle(limit: number = 50): Promise<any[]> {
  const result = await query(
    `SELECT * FROM blob_tx_lifecycle WHERE state = 'FAILED_RETRYABLE' ORDER BY updated_at ASC LIMIT $1`,
    [limit]
  );
  return result.rows;
}

// ═══════════════════════════════════════════════════════
// FEE SHADOW ACCOUNTING MODELS
// ═══════════════════════════════════════════════════════

type BatchFeeShadowInput = {
  batchNumber: bigint;
  l1TxHash?: string | null;
  l1GasUsed?: bigint | null;
  l1EffectiveGasPrice?: bigint | null;
  l1ExecutionFeeWei?: bigint | null;
  l1BlobGasUsed?: bigint | null;
  l1BlobGasPrice?: bigint | null;
  l1BlobFeeWei?: bigint | null;
  l1TotalFeeWei?: bigint | null;
  txCount?: number | null;
  withdrawalCount?: number | null;
  wireSize?: number | null;
  compressedSize?: number | null;
  l2FeeChargedWei?: bigint | null;
  feeDeltaWei?: bigint | null;
  daMode?: 'none' | 'calldata' | 'blob';
};

function nullableBigIntString(value?: bigint | null): string | null {
  return value === undefined || value === null ? null : value.toString();
}

export async function saveBatchFeeShadowAccounting(fee: BatchFeeShadowInput): Promise<void> {
  const text = `
    INSERT INTO batch_fee_shadow_accounting (
      batch_number,
      l1_tx_hash,
      l1_gas_used,
      l1_effective_gas_price,
      l1_execution_fee_wei,
      l1_blob_gas_used,
      l1_blob_gas_price,
      l1_blob_fee_wei,
      l1_total_fee_wei,
      tx_count,
      withdrawal_count,
      wire_size,
      compressed_size,
      l2_fee_charged_wei,
      fee_delta_wei,
      da_mode
    )
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
    ON CONFLICT (batch_number) DO UPDATE SET
      l1_tx_hash = EXCLUDED.l1_tx_hash,
      l1_gas_used = EXCLUDED.l1_gas_used,
      l1_effective_gas_price = EXCLUDED.l1_effective_gas_price,
      l1_execution_fee_wei = EXCLUDED.l1_execution_fee_wei,
      l1_blob_gas_used = EXCLUDED.l1_blob_gas_used,
      l1_blob_gas_price = EXCLUDED.l1_blob_gas_price,
      l1_blob_fee_wei = EXCLUDED.l1_blob_fee_wei,
      l1_total_fee_wei = EXCLUDED.l1_total_fee_wei,
      tx_count = EXCLUDED.tx_count,
      withdrawal_count = EXCLUDED.withdrawal_count,
      wire_size = EXCLUDED.wire_size,
      compressed_size = EXCLUDED.compressed_size,
      l2_fee_charged_wei = EXCLUDED.l2_fee_charged_wei,
      fee_delta_wei = EXCLUDED.fee_delta_wei,
      da_mode = EXCLUDED.da_mode,
      updated_at = NOW()
  `;

  await query(text, [
    fee.batchNumber.toString(),
    fee.l1TxHash || null,
    nullableBigIntString(fee.l1GasUsed),
    nullableBigIntString(fee.l1EffectiveGasPrice),
    nullableBigIntString(fee.l1ExecutionFeeWei),
    nullableBigIntString(fee.l1BlobGasUsed),
    nullableBigIntString(fee.l1BlobGasPrice),
    nullableBigIntString(fee.l1BlobFeeWei),
    nullableBigIntString(fee.l1TotalFeeWei),
    fee.txCount ?? null,
    fee.withdrawalCount ?? null,
    fee.wireSize ?? null,
    fee.compressedSize ?? null,
    nullableBigIntString(fee.l2FeeChargedWei),
    nullableBigIntString(fee.feeDeltaWei),
    fee.daMode || 'none',
  ]);
}
