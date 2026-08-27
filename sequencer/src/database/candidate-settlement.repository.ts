import { PoolClient } from 'pg';
import { ethers } from 'ethers';
import { getPool } from './connection';
import { BlobTxLifecycleState } from '../types';
import { assertBlobLifecycleTransition } from '../services/candidate-blob-lifecycle';

const CANDIDATE_SETTLEMENT_LOCK_ID = 1_414_514_005;

export interface CandidateBatchArtifactRecord {
  epochId: string;
  batchNumber: bigint;
  l2StartBlock: bigint;
  l2EndBlock: bigint;
  headerHash: string;
  headerJson: string;
  outputRoot: string;
  submitCalldata: string;
  codecHash: string;
  codecData: Buffer;
  codecCanonicalJson: string;
  compressedHash: string;
  compressedData: Buffer;
  compressionAlgorithm: 'zstd';
  blobVersionedHashes: string[];
  artifactManifestHash?: string | null;
}

export interface CandidateBlobLifecycleRecord {
  epochId: string;
  batchNumber: bigint;
  state: BlobTxLifecycleState;
  signerAddress: string | null;
  nonce: bigint | null;
  txHash: string | null;
  replacementTxHash: string | null;
  rawSignedTransaction: string | null;
  transactionRequest: Record<string, unknown> | null;
  blobVersionedHashes: string[];
  daCommitment: string | null;
  daDataHash: string | null;
  daByteSize: number | null;
  headerHash: string | null;
  attempts: number;
  failureCode: string | null;
  failureReason: string | null;
  l1BlockNumber: bigint | null;
  l1BlockHash: string | null;
  confirmations: number;
  verification: Record<string, unknown> | null;
  firstSentAt: Date | null;
  lastBroadcastAt: Date | null;
  verifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CandidateLifecycleTransition {
  epochId: string;
  batchNumber: bigint;
  nextState: BlobTxLifecycleState;
  signerAddress?: string | null;
  nonce?: bigint | null;
  txHash?: string | null;
  replacementTxHash?: string | null;
  rawSignedTransaction?: string | null;
  transactionRequest?: Record<string, unknown> | null;
  blobVersionedHashes?: string[] | null;
  daCommitment?: string | null;
  daDataHash?: string | null;
  daByteSize?: number | null;
  headerHash?: string | null;
  attempts?: number;
  failureCode?: string | null;
  failureReason?: string | null;
  l1BlockNumber?: bigint | null;
  l1BlockHash?: string | null;
  confirmations?: number;
  verification?: Record<string, unknown> | null;
}

export interface CandidateBatchFitCheckRecord {
  epochId: string;
  batchNumber: bigint;
  l2StartBlock: bigint;
  l2EndBlock: bigint;
  blockHash: string;
  configVersion: bigint;
  configHash: string;
  headerHash: string;
  codecHash: string;
  compressedHash: string;
  codecSize: number;
  compressedSize: number;
  blobCount: number;
  canonicalized: boolean;
  canonicalizedAt: Date | null;
}

export interface CandidateBatchSealRecord {
  epochId: string;
  batchNumber: bigint;
  l2StartBlock: bigint;
  l2EndBlock: bigint;
  configVersion: bigint;
  configHash: string;
  reason: string;
  expectedHeaderHash: string;
  expectedCodecHash: string;
  expectedCompressedHash: string;
  expectedCodecSize: number;
  expectedCompressedSize: number;
  expectedBlobCount: number;
  releasedAt: Date | null;
  releaseL1TxHash: string | null;
}

export class CandidateSettlementRepository {
  async savePrecanonicalFitCheck(input: CandidateBatchFitCheckRecord): Promise<void> {
    validateEpochId(input.epochId);
    validateFitCheck(input);
    await this.transaction(async (client) => {
      const existing = await client.query(
        `SELECT * FROM candidate_batch_fit_checks
         WHERE epoch_id=$1 AND batch_number=$2 AND l2_end_block=$3 FOR UPDATE`,
        [input.epochId, input.batchNumber.toString(), input.l2EndBlock.toString()],
      );
      if (existing.rowCount) {
        const current = rowToFitCheck(existing.rows[0]);
        if (current.canonicalized && !sameFitCheck(current, input)) {
          throw new Error(
            `Canonical candidate fit check ${input.epochId}/${input.batchNumber}/${input.l2EndBlock} cannot change`,
          );
        }
        if (current.canonicalized) return;
      }
      await client.query(
        `INSERT INTO candidate_batch_fit_checks (
           epoch_id,batch_number,l2_start_block,l2_end_block,block_hash,
           config_version,config_hash,header_hash,codec_hash,compressed_hash,
           codec_size,compressed_size,blob_count,canonicalized,canonicalized_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,FALSE,NULL)
         ON CONFLICT (epoch_id,batch_number,l2_end_block) DO UPDATE SET
           l2_start_block=EXCLUDED.l2_start_block,
           block_hash=EXCLUDED.block_hash,
           config_version=EXCLUDED.config_version,
           config_hash=EXCLUDED.config_hash,
           header_hash=EXCLUDED.header_hash,
           codec_hash=EXCLUDED.codec_hash,
           compressed_hash=EXCLUDED.compressed_hash,
           codec_size=EXCLUDED.codec_size,
           compressed_size=EXCLUDED.compressed_size,
           blob_count=EXCLUDED.blob_count,
           updated_at=NOW()
         WHERE candidate_batch_fit_checks.canonicalized=FALSE`,
        fitCheckValues(input),
      );
    });
  }

  async getFitCheck(
    epochId: string,
    batchNumber: bigint,
    l2EndBlock: bigint,
  ): Promise<CandidateBatchFitCheckRecord | null> {
    validateEpochId(epochId);
    const result = await getPool().query(
      `SELECT * FROM candidate_batch_fit_checks
       WHERE epoch_id=$1 AND batch_number=$2 AND l2_end_block=$3`,
      [epochId, batchNumber.toString(), l2EndBlock.toString()],
    );
    return result.rowCount ? rowToFitCheck(result.rows[0]) : null;
  }

  async getFitCheckByBlock(
    epochId: string,
    l2EndBlock: bigint,
  ): Promise<CandidateBatchFitCheckRecord | null> {
    validateEpochId(epochId);
    const result = await getPool().query(
      `SELECT * FROM candidate_batch_fit_checks WHERE epoch_id=$1 AND l2_end_block=$2`,
      [epochId, l2EndBlock.toString()],
    );
    return result.rowCount ? rowToFitCheck(result.rows[0]) : null;
  }

  async markFitCheckCanonical(input: {
    epochId: string;
    batchNumber: bigint;
    l2EndBlock: bigint;
    blockHash: string;
  }): Promise<CandidateBatchFitCheckRecord> {
    validateEpochId(input.epochId);
    const blockHash = normalizeHash(input.blockHash);
    return this.transaction(async (client) => {
      const result = await client.query(
        `SELECT * FROM candidate_batch_fit_checks
         WHERE epoch_id=$1 AND batch_number=$2 AND l2_end_block=$3 FOR UPDATE`,
        [input.epochId, input.batchNumber.toString(), input.l2EndBlock.toString()],
      );
      if (!result.rowCount) throw new Error('Cannot canonicalize a missing candidate fit check');
      const current = rowToFitCheck(result.rows[0]);
      if (current.blockHash !== blockHash) {
        throw new Error(
          `Candidate fit check block hash mismatch expected=${current.blockHash} actual=${blockHash}`,
        );
      }
      if (!current.canonicalized) {
        await client.query(
          `UPDATE candidate_batch_fit_checks
           SET canonicalized=TRUE, canonicalized_at=NOW(), updated_at=NOW()
           WHERE epoch_id=$1 AND batch_number=$2 AND l2_end_block=$3`,
          [input.epochId, input.batchNumber.toString(), input.l2EndBlock.toString()],
        );
      }
      const saved = await client.query(
        `SELECT * FROM candidate_batch_fit_checks
         WHERE epoch_id=$1 AND batch_number=$2 AND l2_end_block=$3`,
        [input.epochId, input.batchNumber.toString(), input.l2EndBlock.toString()],
      );
      return rowToFitCheck(saved.rows[0]);
    });
  }

  async sealBatch(input: {
    epochId: string;
    batchNumber: bigint;
    l2StartBlock: bigint;
    l2EndBlock: bigint;
    configVersion: bigint;
    configHash: string;
    reason: string;
  }): Promise<CandidateBatchSealRecord> {
    validateEpochId(input.epochId);
    validateSealReason(input.reason);
    return this.transaction(async (client) => {
      const fitResult = await client.query(
        `SELECT * FROM candidate_batch_fit_checks
         WHERE epoch_id=$1 AND batch_number=$2 AND l2_end_block=$3 FOR UPDATE`,
        [input.epochId, input.batchNumber.toString(), input.l2EndBlock.toString()],
      );
      if (!fitResult.rowCount) throw new Error('Cannot seal a batch without a fit check');
      const fit = rowToFitCheck(fitResult.rows[0]);
      if (!fit.canonicalized) throw new Error('Cannot seal a non-canonical candidate batch prefix');
      if (
        fit.l2StartBlock !== input.l2StartBlock
        || fit.configVersion !== input.configVersion
        || fit.configHash !== normalizeHash(input.configHash)
      ) throw new Error('Candidate seal metadata differs from the canonical fit check');

      const existing = await client.query(
        `SELECT * FROM candidate_batch_seals WHERE epoch_id=$1 AND batch_number=$2 FOR UPDATE`,
        [input.epochId, input.batchNumber.toString()],
      );
      if (existing.rowCount) {
        const current = rowToSeal(existing.rows[0]);
        if (!sealMatchesFit(current, fit) || current.reason !== input.reason) {
          throw new Error(`Candidate batch ${input.epochId}/${input.batchNumber} was sealed differently`);
        }
        return current;
      }
      await client.query(
        `INSERT INTO candidate_batch_seals (
           epoch_id,batch_number,l2_start_block,l2_end_block,config_version,config_hash,
           reason,expected_header_hash,expected_codec_hash,expected_compressed_hash,
           expected_codec_size,expected_compressed_size,expected_blob_count
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          input.epochId,
          input.batchNumber.toString(),
          input.l2StartBlock.toString(),
          input.l2EndBlock.toString(),
          input.configVersion.toString(),
          fit.configHash,
          input.reason,
          fit.headerHash,
          fit.codecHash,
          fit.compressedHash,
          fit.codecSize,
          fit.compressedSize,
          fit.blobCount,
        ],
      );
      const saved = await client.query(
        `SELECT * FROM candidate_batch_seals WHERE epoch_id=$1 AND batch_number=$2`,
        [input.epochId, input.batchNumber.toString()],
      );
      return rowToSeal(saved.rows[0]);
    });
  }

  async getSeal(epochId: string, batchNumber: bigint): Promise<CandidateBatchSealRecord | null> {
    validateEpochId(epochId);
    const result = await getPool().query(
      `SELECT * FROM candidate_batch_seals WHERE epoch_id=$1 AND batch_number=$2`,
      [epochId, batchNumber.toString()],
    );
    return result.rowCount ? rowToSeal(result.rows[0]) : null;
  }

  async getUnreleasedSealAtHead(
    epochId: string,
    l2Head: bigint,
  ): Promise<CandidateBatchSealRecord | null> {
    validateEpochId(epochId);
    const result = await getPool().query(
      `SELECT * FROM candidate_batch_seals
       WHERE epoch_id=$1 AND l2_end_block <= $2 AND released_at IS NULL
       ORDER BY l2_end_block ASC
       LIMIT 1`,
      [epochId, l2Head.toString()],
    );
    return result.rowCount ? rowToSeal(result.rows[0]) : null;
  }

  async getSubmission(epochId: string, batchNumber: bigint): Promise<any | null> {
    validateEpochId(epochId);
    const result = await getPool().query(
      `SELECT * FROM candidate_batch_submissions WHERE epoch_id=$1 AND batch_number=$2`,
      [epochId, batchNumber.toString()],
    );
    return result.rowCount ? result.rows[0] : null;
  }

  async getBuiltArtifactBundle(epochId: string, batchNumber: bigint): Promise<any | null> {
    validateEpochId(epochId);
    const result = await getPool().query(
      `SELECT s.*, a.codec_version, a.compression_version, a.codec_data,
              a.codec_canonical_json, a.compressed_data, a.compression_algorithm
       FROM candidate_batch_submissions s
       JOIN candidate_batch_artifacts a USING (epoch_id,batch_number)
       WHERE s.epoch_id=$1 AND s.batch_number=$2`,
      [epochId, batchNumber.toString()],
    );
    return result.rowCount ? result.rows[0] : null;
  }

  async saveBuiltArtifact(input: CandidateBatchArtifactRecord): Promise<void> {
    validateEpochId(input.epochId);
    validateArtifact(input);
    await this.transaction(async (client) => {
      const existing = await client.query(
        `SELECT header_hash, codec_hash, compressed_hash
         FROM candidate_batch_submissions
         WHERE epoch_id=$1 AND batch_number=$2 FOR UPDATE`,
        [input.epochId, input.batchNumber.toString()],
      );
      if (existing.rowCount) {
        const row = existing.rows[0];
        if (
          normalizeHash(row.header_hash) !== normalizeHash(input.headerHash)
          || normalizeHash(row.codec_hash) !== normalizeHash(input.codecHash)
          || normalizeHash(row.compressed_hash) !== normalizeHash(input.compressedHash)
        ) {
          throw new Error(`Candidate batch ${input.epochId}/${input.batchNumber} was rebuilt differently`);
        }
        return;
      }

      await client.query(
        `INSERT INTO candidate_batch_submissions (
           epoch_id, batch_number, l2_start_block, l2_end_block, status,
           header_hash, header_json, output_root, submit_calldata,
           codec_hash, codec_size, compressed_hash, compressed_size,
           blob_versioned_hashes, artifact_manifest_hash
         ) VALUES ($1,$2,$3,$4,'BUILT',$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13::jsonb,$14)`,
        [
          input.epochId,
          input.batchNumber.toString(),
          input.l2StartBlock.toString(),
          input.l2EndBlock.toString(),
          normalizeHash(input.headerHash),
          input.headerJson,
          normalizeHash(input.outputRoot),
          normalizeBytes(input.submitCalldata),
          normalizeHash(input.codecHash),
          input.codecData.length,
          normalizeHash(input.compressedHash),
          input.compressedData.length,
          JSON.stringify(input.blobVersionedHashes.map(normalizeHash)),
          input.artifactManifestHash ? normalizeHash(input.artifactManifestHash) : null,
        ],
      );
      await client.query(
        `INSERT INTO candidate_batch_artifacts (
           epoch_id, batch_number, codec_version, compression_version,
           codec_data, codec_canonical_json, compressed_data, compression_algorithm
         ) VALUES ($1,$2,3,1,$3,$4::jsonb,$5,$6)`,
        [
          input.epochId,
          input.batchNumber.toString(),
          input.codecData,
          input.codecCanonicalJson,
          input.compressedData,
          input.compressionAlgorithm,
        ],
      );
    });
  }

  async getLifecycle(epochId: string, batchNumber: bigint): Promise<CandidateBlobLifecycleRecord | null> {
    validateEpochId(epochId);
    const result = await getPool().query(
      `SELECT * FROM candidate_blob_tx_lifecycle WHERE epoch_id=$1 AND batch_number=$2`,
      [epochId, batchNumber.toString()],
    );
    return result.rowCount ? rowToLifecycle(result.rows[0]) : null;
  }

  async getUnfinishedLifecycle(epochId: string): Promise<CandidateBlobLifecycleRecord[]> {
    validateEpochId(epochId);
    const result = await getPool().query(
      `SELECT * FROM candidate_blob_tx_lifecycle
       WHERE epoch_id=$1 AND state NOT IN ('VERIFIED','FAILED_FATAL')
       ORDER BY batch_number`,
      [epochId],
    );
    return result.rows.map(rowToLifecycle);
  }

  async transitionLifecycle(input: CandidateLifecycleTransition): Promise<CandidateBlobLifecycleRecord> {
    validateEpochId(input.epochId);
    return this.transaction(async (client) => {
      const existing = await client.query(
        `SELECT * FROM candidate_blob_tx_lifecycle
         WHERE epoch_id=$1 AND batch_number=$2 FOR UPDATE`,
        [input.epochId, input.batchNumber.toString()],
      );
      const current = existing.rowCount ? rowToLifecycle(existing.rows[0]) : null;
      assertBlobLifecycleTransition(current?.state ?? null, input.nextState);
      const merged = mergeLifecycle(current, input);
      validateLifecycleRecord(merged);

      await client.query(
        `INSERT INTO candidate_blob_tx_lifecycle (
           epoch_id, batch_number, state, signer_address, nonce, tx_hash,
           replacement_tx_hash, raw_signed_transaction, transaction_request,
           blob_versioned_hashes, da_commitment, da_data_hash, da_byte_size,
           header_hash, attempts, failure_code, failure_reason, l1_block_number,
           l1_block_hash, confirmations, verification, first_sent_at,
           last_broadcast_at, verified_at
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13,$14,
           $15,$16,$17,$18,$19,$20,$21::jsonb,$22,$23,$24
         )
         ON CONFLICT (epoch_id,batch_number) DO UPDATE SET
           state=EXCLUDED.state, signer_address=EXCLUDED.signer_address,
           nonce=EXCLUDED.nonce, tx_hash=EXCLUDED.tx_hash,
           replacement_tx_hash=EXCLUDED.replacement_tx_hash,
           raw_signed_transaction=EXCLUDED.raw_signed_transaction,
           transaction_request=EXCLUDED.transaction_request,
           blob_versioned_hashes=EXCLUDED.blob_versioned_hashes,
           da_commitment=EXCLUDED.da_commitment, da_data_hash=EXCLUDED.da_data_hash,
           da_byte_size=EXCLUDED.da_byte_size, header_hash=EXCLUDED.header_hash,
           attempts=EXCLUDED.attempts, failure_code=EXCLUDED.failure_code,
           failure_reason=EXCLUDED.failure_reason, l1_block_number=EXCLUDED.l1_block_number,
           l1_block_hash=EXCLUDED.l1_block_hash, confirmations=EXCLUDED.confirmations,
           verification=EXCLUDED.verification, first_sent_at=EXCLUDED.first_sent_at,
           last_broadcast_at=EXCLUDED.last_broadcast_at, verified_at=EXCLUDED.verified_at,
           updated_at=NOW()`,
        lifecycleValues(merged),
      );
      const saved = await client.query(
        `SELECT * FROM candidate_blob_tx_lifecycle WHERE epoch_id=$1 AND batch_number=$2`,
        [input.epochId, input.batchNumber.toString()],
      );
      return rowToLifecycle(saved.rows[0]);
    });
  }

  async markSubmitted(input: {
    epochId: string;
    batchNumber: bigint;
    txHash: string;
    l1BlockNumber: bigint;
  }): Promise<void> {
    validateEpochId(input.epochId);
    const txHash = normalizeHash(input.txHash);
    await this.transaction(async (client) => {
      const updated = await client.query(
        `UPDATE candidate_batch_submissions
         SET status='CONFIRMED', l1_tx_hash=$3, l1_block_number=$4, updated_at=NOW()
         WHERE epoch_id=$1 AND batch_number=$2
         RETURNING batch_number`,
        [input.epochId, input.batchNumber.toString(), txHash, input.l1BlockNumber.toString()],
      );
      if (!updated.rowCount) throw new Error('Cannot confirm a missing candidate batch submission');
      const released = await client.query(
        `UPDATE candidate_batch_seals
         SET released_at=COALESCE(released_at,NOW()),
             release_l1_tx_hash=COALESCE(release_l1_tx_hash,$3), updated_at=NOW()
         WHERE epoch_id=$1 AND batch_number=$2
           AND (release_l1_tx_hash IS NULL OR release_l1_tx_hash=$3)
         RETURNING release_l1_tx_hash`,
        [input.epochId, input.batchNumber.toString(), txHash],
      );
      if (!released.rowCount) {
        throw new Error('Candidate confirmation has no matching deterministic batch seal');
      }
    });
  }

  async setArtifactManifestHash(input: {
    epochId: string;
    batchNumber: bigint;
    manifestHash: string;
  }): Promise<void> {
    await getPool().query(
      `UPDATE candidate_batch_submissions
       SET artifact_manifest_hash=$3, updated_at=NOW()
       WHERE epoch_id=$1 AND batch_number=$2`,
      [input.epochId, input.batchNumber.toString(), normalizeHash(input.manifestHash)],
    );
  }

  async markVerified(input: {
    epochId: string;
    batchNumber: bigint;
    manifestHash: string;
    verification: Record<string, unknown>;
  }): Promise<CandidateBlobLifecycleRecord> {
    validateEpochId(input.epochId);
    const manifestHash = normalizeHash(input.manifestHash);
    if (!input.verification || typeof input.verification !== 'object') {
      throw new Error('Candidate verification evidence is required');
    }
    return this.transaction(async (client) => {
      const submission = await client.query(
        `SELECT status,artifact_manifest_hash FROM candidate_batch_submissions
         WHERE epoch_id=$1 AND batch_number=$2 FOR UPDATE`,
        [input.epochId, input.batchNumber.toString()],
      );
      const lifecycleResult = await client.query(
        `SELECT * FROM candidate_blob_tx_lifecycle
         WHERE epoch_id=$1 AND batch_number=$2 FOR UPDATE`,
        [input.epochId, input.batchNumber.toString()],
      );
      if (!submission.rowCount || !lifecycleResult.rowCount) {
        throw new Error('Cannot verify a missing candidate submission lifecycle');
      }
      const row = submission.rows[0];
      if (!['CONFIRMED', 'VERIFIED'].includes(row.status)) {
        throw new Error(`Candidate submission must be CONFIRMED before verification, not ${row.status}`);
      }
      if (row.artifact_manifest_hash && normalizeHash(row.artifact_manifest_hash) !== manifestHash) {
        throw new Error('Candidate artifact manifest changed before independent verification');
      }
      const current = rowToLifecycle(lifecycleResult.rows[0]);
      assertBlobLifecycleTransition(current.state, 'VERIFIED');
      if (current.state === 'VERIFIED') {
        if (
          typeof current.verification?.evidenceHash !== 'string'
          || current.verification.evidenceHash !== input.verification.evidenceHash
        ) {
          throw new Error('Candidate batch was already verified with different evidence');
        }
        return current;
      }

      await client.query(
        `UPDATE candidate_blob_tx_lifecycle
         SET state='VERIFIED', verification=$3::jsonb, verified_at=NOW(),
             failure_code=NULL, failure_reason=NULL, updated_at=NOW()
         WHERE epoch_id=$1 AND batch_number=$2 AND state='CONFIRMED'`,
        [input.epochId, input.batchNumber.toString(), JSON.stringify(input.verification)],
      );
      await client.query(
        `UPDATE candidate_batch_submissions
         SET status='VERIFIED', artifact_manifest_hash=$3, updated_at=NOW()
         WHERE epoch_id=$1 AND batch_number=$2 AND status IN ('CONFIRMED','VERIFIED')`,
        [input.epochId, input.batchNumber.toString(), manifestHash],
      );
      const saved = await client.query(
        `SELECT * FROM candidate_blob_tx_lifecycle WHERE epoch_id=$1 AND batch_number=$2`,
        [input.epochId, input.batchNumber.toString()],
      );
      const verified = rowToLifecycle(saved.rows[0]);
      validateLifecycleRecord(verified);
      return verified;
    });
  }

  async saveFeeShadow(input: {
    epochId: string;
    batchNumber: bigint;
    l1TxHash: string;
    l1ExecutionFeeWei: bigint;
    l1BlobFeeWei: bigint;
    transactionCount: number;
    withdrawalCount: number;
    codecSize: number;
    compressedSize: number;
  }): Promise<void> {
    const total = input.l1ExecutionFeeWei + input.l1BlobFeeWei;
    await getPool().query(
      `INSERT INTO candidate_batch_fee_shadow (
         epoch_id,batch_number,l1_tx_hash,l1_execution_fee_wei,l1_blob_fee_wei,
         l1_total_fee_wei,transaction_count,withdrawal_count,codec_size,compressed_size
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (epoch_id,batch_number) DO UPDATE SET
         l1_tx_hash=EXCLUDED.l1_tx_hash,
         l1_execution_fee_wei=EXCLUDED.l1_execution_fee_wei,
         l1_blob_fee_wei=EXCLUDED.l1_blob_fee_wei,
         l1_total_fee_wei=EXCLUDED.l1_total_fee_wei,
         transaction_count=EXCLUDED.transaction_count,
         withdrawal_count=EXCLUDED.withdrawal_count,
         codec_size=EXCLUDED.codec_size,
         compressed_size=EXCLUDED.compressed_size,
         updated_at=NOW()`,
      [
        input.epochId,
        input.batchNumber.toString(),
        normalizeHash(input.l1TxHash),
        input.l1ExecutionFeeWei.toString(),
        input.l1BlobFeeWei.toString(),
        total.toString(),
        input.transactionCount,
        input.withdrawalCount,
        input.codecSize,
        input.compressedSize,
      ],
    );
  }

  private async transaction<T>(callback: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await getPool().connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      await client.query('SELECT pg_advisory_xact_lock($1)', [CANDIDATE_SETTLEMENT_LOCK_ID]);
      const result = await callback(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

function mergeLifecycle(
  current: CandidateBlobLifecycleRecord | null,
  input: CandidateLifecycleTransition,
): CandidateBlobLifecycleRecord {
  const now = new Date();
  const pick = <T>(value: T | null | undefined, previous: T | null): T | null =>
    value === undefined ? previous : value;
  const next: CandidateBlobLifecycleRecord = {
    epochId: input.epochId,
    batchNumber: input.batchNumber,
    state: input.nextState,
    signerAddress: pick(input.signerAddress, current?.signerAddress ?? null),
    nonce: pick(input.nonce, current?.nonce ?? null),
    txHash: pick(input.txHash, current?.txHash ?? null),
    replacementTxHash: pick(input.replacementTxHash, current?.replacementTxHash ?? null),
    rawSignedTransaction: pick(input.rawSignedTransaction, current?.rawSignedTransaction ?? null),
    transactionRequest: pick(input.transactionRequest, current?.transactionRequest ?? null),
    blobVersionedHashes: pick(input.blobVersionedHashes, current?.blobVersionedHashes ?? []) ?? [],
    daCommitment: pick(input.daCommitment, current?.daCommitment ?? null),
    daDataHash: pick(input.daDataHash, current?.daDataHash ?? null),
    daByteSize: pick(input.daByteSize, current?.daByteSize ?? null),
    headerHash: pick(input.headerHash, current?.headerHash ?? null),
    attempts: input.attempts ?? current?.attempts ?? 0,
    failureCode: pick(input.failureCode, current?.failureCode ?? null),
    failureReason: pick(input.failureReason, current?.failureReason ?? null),
    l1BlockNumber: pick(input.l1BlockNumber, current?.l1BlockNumber ?? null),
    l1BlockHash: pick(input.l1BlockHash, current?.l1BlockHash ?? null),
    confirmations: input.confirmations ?? current?.confirmations ?? 0,
    verification: pick(input.verification, current?.verification ?? null),
    firstSentAt: current?.firstSentAt ?? (input.nextState === 'SENT' ? now : null),
    lastBroadcastAt: input.nextState === 'SENT' ? now : current?.lastBroadcastAt ?? null,
    verifiedAt: current?.verifiedAt ?? (input.nextState === 'VERIFIED' ? now : null),
    createdAt: current?.createdAt ?? now,
    updatedAt: now,
  };
  if (input.nextState !== 'FAILED_RETRYABLE' && input.nextState !== 'FAILED_FATAL') {
    next.failureCode = null;
    next.failureReason = null;
  }
  return next;
}

function lifecycleValues(value: CandidateBlobLifecycleRecord): unknown[] {
  return [
    value.epochId,
    value.batchNumber.toString(),
    value.state,
    value.signerAddress,
    value.nonce?.toString() ?? null,
    value.txHash,
    value.replacementTxHash,
    value.rawSignedTransaction ? Buffer.from(ethers.getBytes(value.rawSignedTransaction)) : null,
    value.transactionRequest ? JSON.stringify(value.transactionRequest) : null,
    JSON.stringify(value.blobVersionedHashes),
    value.daCommitment,
    value.daDataHash,
    value.daByteSize,
    value.headerHash,
    value.attempts,
    value.failureCode,
    value.failureReason,
    value.l1BlockNumber?.toString() ?? null,
    value.l1BlockHash,
    value.confirmations,
    value.verification ? JSON.stringify(value.verification) : null,
    value.firstSentAt,
    value.lastBroadcastAt,
    value.verifiedAt,
  ];
}

function rowToLifecycle(row: any): CandidateBlobLifecycleRecord {
  return {
    epochId: row.epoch_id,
    batchNumber: BigInt(row.batch_number),
    state: row.state,
    signerAddress: row.signer_address,
    nonce: row.nonce === null ? null : BigInt(row.nonce),
    txHash: row.tx_hash,
    replacementTxHash: row.replacement_tx_hash,
    rawSignedTransaction: row.raw_signed_transaction
      ? ethers.hexlify(row.raw_signed_transaction)
      : null,
    transactionRequest: row.transaction_request,
    blobVersionedHashes: parseStringArray(row.blob_versioned_hashes),
    daCommitment: row.da_commitment,
    daDataHash: row.da_data_hash,
    daByteSize: row.da_byte_size === null ? null : Number(row.da_byte_size),
    headerHash: row.header_hash,
    attempts: Number(row.attempts),
    failureCode: row.failure_code,
    failureReason: row.failure_reason,
    l1BlockNumber: row.l1_block_number === null ? null : BigInt(row.l1_block_number),
    l1BlockHash: row.l1_block_hash,
    confirmations: Number(row.confirmations),
    verification: row.verification,
    firstSentAt: row.first_sent_at,
    lastBroadcastAt: row.last_broadcast_at,
    verifiedAt: row.verified_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function validateArtifact(input: CandidateBatchArtifactRecord): void {
  if (input.batchNumber < 1n || input.l2StartBlock < 1n || input.l2EndBlock < input.l2StartBlock) {
    throw new Error('Invalid candidate batch artifact range');
  }
  normalizeHash(input.headerHash);
  normalizeHash(input.outputRoot);
  normalizeHash(input.codecHash);
  normalizeHash(input.compressedHash);
  normalizeBytes(input.submitCalldata);
  if (ethers.keccak256(input.codecData).toLowerCase() !== input.codecHash.toLowerCase()) {
    throw new Error('Candidate Codec V3 hash mismatch');
  }
  if (ethers.keccak256(input.compressedData).toLowerCase() !== input.compressedHash.toLowerCase()) {
    throw new Error('Candidate compressed artifact hash mismatch');
  }
  if (input.blobVersionedHashes.length < 1 || input.blobVersionedHashes.length > 6) {
    throw new Error('Candidate artifact must contain 1-6 blob hashes');
  }
  input.blobVersionedHashes.forEach(normalizeHash);
  JSON.parse(input.headerJson);
  JSON.parse(input.codecCanonicalJson);
}

function validateFitCheck(input: CandidateBatchFitCheckRecord): void {
  if (
    input.batchNumber < 1n
    || input.l2StartBlock < 1n
    || input.l2EndBlock < input.l2StartBlock
    || input.configVersion < 1n
  ) throw new Error('Invalid candidate batch fit-check range or config version');
  normalizeHash(input.blockHash);
  normalizeHash(input.configHash);
  normalizeHash(input.headerHash);
  normalizeHash(input.codecHash);
  normalizeHash(input.compressedHash);
  if (
    !Number.isSafeInteger(input.codecSize)
    || input.codecSize <= 0
    || !Number.isSafeInteger(input.compressedSize)
    || input.compressedSize <= 0
    || !Number.isSafeInteger(input.blobCount)
    || input.blobCount < 1
    || input.blobCount > 6
  ) throw new Error('Invalid candidate batch fit-check capacity values');
}

function fitCheckValues(input: CandidateBatchFitCheckRecord): unknown[] {
  return [
    input.epochId,
    input.batchNumber.toString(),
    input.l2StartBlock.toString(),
    input.l2EndBlock.toString(),
    normalizeHash(input.blockHash),
    input.configVersion.toString(),
    normalizeHash(input.configHash),
    normalizeHash(input.headerHash),
    normalizeHash(input.codecHash),
    normalizeHash(input.compressedHash),
    input.codecSize,
    input.compressedSize,
    input.blobCount,
  ];
}

function rowToFitCheck(row: any): CandidateBatchFitCheckRecord {
  return {
    epochId: row.epoch_id,
    batchNumber: BigInt(row.batch_number),
    l2StartBlock: BigInt(row.l2_start_block),
    l2EndBlock: BigInt(row.l2_end_block),
    blockHash: normalizeHash(row.block_hash),
    configVersion: BigInt(row.config_version),
    configHash: normalizeHash(row.config_hash),
    headerHash: normalizeHash(row.header_hash),
    codecHash: normalizeHash(row.codec_hash),
    compressedHash: normalizeHash(row.compressed_hash),
    codecSize: safeDatabaseNumber(row.codec_size, 'fit_check.codec_size'),
    compressedSize: safeDatabaseNumber(row.compressed_size, 'fit_check.compressed_size'),
    blobCount: safeDatabaseNumber(row.blob_count, 'fit_check.blob_count'),
    canonicalized: Boolean(row.canonicalized),
    canonicalizedAt: row.canonicalized_at,
  };
}

function sameFitCheck(
  left: CandidateBatchFitCheckRecord,
  right: CandidateBatchFitCheckRecord,
): boolean {
  return left.epochId === right.epochId
    && left.batchNumber === right.batchNumber
    && left.l2StartBlock === right.l2StartBlock
    && left.l2EndBlock === right.l2EndBlock
    && left.blockHash === normalizeHash(right.blockHash)
    && left.configVersion === right.configVersion
    && left.configHash === normalizeHash(right.configHash)
    && left.headerHash === normalizeHash(right.headerHash)
    && left.codecHash === normalizeHash(right.codecHash)
    && left.compressedHash === normalizeHash(right.compressedHash)
    && left.codecSize === right.codecSize
    && left.compressedSize === right.compressedSize
    && left.blobCount === right.blobCount;
}

function rowToSeal(row: any): CandidateBatchSealRecord {
  return {
    epochId: row.epoch_id,
    batchNumber: BigInt(row.batch_number),
    l2StartBlock: BigInt(row.l2_start_block),
    l2EndBlock: BigInt(row.l2_end_block),
    configVersion: BigInt(row.config_version),
    configHash: normalizeHash(row.config_hash),
    reason: row.reason,
    expectedHeaderHash: normalizeHash(row.expected_header_hash),
    expectedCodecHash: normalizeHash(row.expected_codec_hash),
    expectedCompressedHash: normalizeHash(row.expected_compressed_hash),
    expectedCodecSize: safeDatabaseNumber(row.expected_codec_size, 'seal.expected_codec_size'),
    expectedCompressedSize: safeDatabaseNumber(row.expected_compressed_size, 'seal.expected_compressed_size'),
    expectedBlobCount: safeDatabaseNumber(row.expected_blob_count, 'seal.expected_blob_count'),
    releasedAt: row.released_at,
    releaseL1TxHash: row.release_l1_tx_hash ? normalizeHash(row.release_l1_tx_hash) : null,
  };
}

function sealMatchesFit(
  seal: CandidateBatchSealRecord,
  fit: CandidateBatchFitCheckRecord,
): boolean {
  return seal.batchNumber === fit.batchNumber
    && seal.l2StartBlock === fit.l2StartBlock
    && seal.l2EndBlock === fit.l2EndBlock
    && seal.configVersion === fit.configVersion
    && seal.configHash === fit.configHash
    && seal.expectedHeaderHash === fit.headerHash
    && seal.expectedCodecHash === fit.codecHash
    && seal.expectedCompressedHash === fit.compressedHash
    && seal.expectedCodecSize === fit.codecSize
    && seal.expectedCompressedSize === fit.compressedSize
    && seal.expectedBlobCount === fit.blobCount;
}

function validateSealReason(value: string): void {
  if (!/^(?:MAX_BLOCKS|CAPACITY_[A-Z0-9_]{1,48})$/.test(value)) {
    throw new Error(`Invalid candidate batch seal reason: ${value}`);
  }
}

function safeDatabaseNumber(value: unknown, field: string): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0) {
    throw new Error(`${field} exceeds the JavaScript safe integer range`);
  }
  return result;
}

function validateLifecycleRecord(record: CandidateBlobLifecycleRecord): void {
  if (record.attempts < 1 || !Number.isSafeInteger(record.attempts)) {
    throw new Error('Candidate lifecycle attempts must be a positive integer');
  }
  if (record.state !== 'CREATED') {
    if (!record.signerAddress || !ethers.isAddress(record.signerAddress)) {
      throw new Error(`${record.state} lifecycle requires a signer address`);
    }
    if (record.nonce === null) throw new Error(`${record.state} lifecycle requires a nonce`);
  }
  if (record.state === 'SIGNED' && !record.rawSignedTransaction) {
    throw new Error('SIGNED lifecycle requires durable raw transaction bytes');
  }
  if (['SENT', 'MINED', 'CONFIRMED', 'VERIFIED'].includes(record.state) && !record.txHash) {
    throw new Error(`${record.state} lifecycle requires a transaction hash`);
  }
  if (['MINED', 'CONFIRMED', 'VERIFIED'].includes(record.state)) {
    if (record.l1BlockNumber === null || !record.l1BlockHash) {
      throw new Error(`${record.state} lifecycle requires a canonical L1 block`);
    }
  }
  if (record.state === 'VERIFIED' && !record.verification) {
    throw new Error('VERIFIED lifecycle requires independent verification evidence');
  }
  if (record.state === 'FAILED_RETRYABLE' || record.state === 'FAILED_FATAL') {
    if (!record.failureCode || !record.failureReason) {
      throw new Error(`${record.state} lifecycle requires classified failure details`);
    }
  }
}

function parseStringArray(value: unknown): string[] {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  if (parsed === null || parsed === undefined) return [];
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string')) {
    throw new Error('Invalid candidate lifecycle blob hash list');
  }
  return parsed.map(normalizeHash);
}

function validateEpochId(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) {
    throw new Error(`Invalid settlement epoch id: ${value}`);
  }
}

function normalizeHash(value: string): string {
  if (!ethers.isHexString(value, 32)) throw new Error(`Invalid bytes32: ${value}`);
  return value.toLowerCase();
}

function normalizeBytes(value: string): string {
  if (!ethers.isHexString(value)) throw new Error('Invalid hex bytes');
  return ethers.hexlify(ethers.getBytes(value)).toLowerCase();
}
