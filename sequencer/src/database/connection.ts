import { Pool, PoolClient } from 'pg';
import { logger } from '../utils/logger';
import { SequencerError, ErrorCode } from '../types';

// ═══════════════════════════════════════════════════════
// DATABASE CONNECTION
// ═══════════════════════════════════════════════════════

let pool: Pool | null = null;

/**
 * Initialize database connection pool
 */
export async function initDatabase(databaseUrl: string): Promise<void> {
  logger.info('Initializing database connection...');
  
  try {
    pool = new Pool({
      connectionString: databaseUrl,
      max: 20,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
    });
    
    // Test connection
    const client = await pool.connect();
    await client.query('SELECT NOW()');
    client.release();
    
    logger.info('Database connected successfully');
    
    // Run migrations
    await runMigrations();
    
  } catch (error) {
    logger.error('Failed to connect to database', { error });
    throw new SequencerError(
      'Database connection failed',
      ErrorCode.DATABASE_ERROR,
      error
    );
  }
}

/**
 * Get database pool
 */
export function getPool(): Pool {
  if (!pool) {
    throw new SequencerError(
      'Database not initialized',
      ErrorCode.DATABASE_ERROR
    );
  }
  return pool;
}

/**
 * Execute query
 */
export async function query(text: string, params?: any[]): Promise<any> {
  const pool = getPool();
  try {
    const result = await pool.query(text, params);
    return result;
  } catch (error) {
    logger.error('Database query failed', { text, error });
    throw error;
  }
}

/**
 * Close database connection
 */
export async function closeDatabase(): Promise<void> {
  if (pool) {
    logger.info('Closing database connection...');
    await pool.end();
    pool = null;
    logger.info('Database connection closed');
  }
}

/**
 * Run database migrations
 */
async function runMigrations(): Promise<void> {
  logger.info('Running database migrations...');
  
  const migrations = [
    // Create deposits table
    `
    CREATE TABLE IF NOT EXISTS deposits (
      id SERIAL PRIMARY KEY,
      deposit_id VARCHAR(66) UNIQUE NOT NULL,
      token_address VARCHAR(42) NOT NULL,
      recipient VARCHAR(42) NOT NULL,
      amount VARCHAR(78) NOT NULL,
      l1_block_number BIGINT NOT NULL,
      l1_tx_hash VARCHAR(66) NOT NULL,
      processed BOOLEAN DEFAULT FALSE,
      l2_tx_hash VARCHAR(66),
      created_at TIMESTAMP DEFAULT NOW(),
      processed_at TIMESTAMP
    );
    `,
    
    // Create withdrawals table
    `
    CREATE TABLE IF NOT EXISTS withdrawals (
      id SERIAL PRIMARY KEY,
      withdrawal_id VARCHAR(66) UNIQUE NOT NULL,
      token_address VARCHAR(42) NOT NULL,
      sender VARCHAR(42) NOT NULL,
      recipient VARCHAR(42) NOT NULL,
      amount VARCHAR(78) NOT NULL,
      l2_block_number BIGINT NOT NULL,
      l2_tx_hash VARCHAR(66) NOT NULL,
      queued BOOLEAN DEFAULT FALSE,
      finalized BOOLEAN DEFAULT FALSE,
      quarantined BOOLEAN DEFAULT FALSE,
      quarantine_reason TEXT,
      l1_tx_hash VARCHAR(66),
      finalization_tx_hash VARCHAR(66),
      created_at TIMESTAMP DEFAULT NOW(),
      queued_at TIMESTAMP,
      finalized_at TIMESTAMP,
      quarantined_at TIMESTAMP
    );
    `,
    
    // Create batches table
    `
    CREATE TABLE IF NOT EXISTS batches (
      id SERIAL PRIMARY KEY,
      batch_number BIGINT UNIQUE NOT NULL,
      l2_start_block BIGINT NOT NULL,
      l2_end_block BIGINT NOT NULL,
      state_root VARCHAR(66) NOT NULL,
      transactions_root VARCHAR(66) NOT NULL,
      l1_tx_hash VARCHAR(66),
      submitted BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT NOW(),
      submitted_at TIMESTAMP
    );
    `,

    // Persist the exact withdrawal set used for each submitted Merkle root.
    // The current L1 bridge verifies against the latest batch root, so the
    // submitter must be able to rebuild that exact root after a restart.
    `
    CREATE TABLE IF NOT EXISTS batch_withdrawals (
      batch_number BIGINT NOT NULL,
      withdrawal_id VARCHAR(66) NOT NULL REFERENCES withdrawals(withdrawal_id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT NOW(),
      PRIMARY KEY (batch_number, withdrawal_id)
    );
    `,
    
    // Create sequencer_state table
    `
    CREATE TABLE IF NOT EXISTS sequencer_state (
      id SERIAL PRIMARY KEY,
      key VARCHAR(255) UNIQUE NOT NULL,
      value TEXT NOT NULL,
      updated_at TIMESTAMP DEFAULT NOW()
    );
    `,
    
    // Create indexes
    `CREATE INDEX IF NOT EXISTS idx_deposits_processed ON deposits(processed);`,
    `CREATE INDEX IF NOT EXISTS idx_deposits_l1_block ON deposits(l1_block_number);`,
    `CREATE INDEX IF NOT EXISTS idx_withdrawals_queued ON withdrawals(queued);`,
    `ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS finalization_tx_hash VARCHAR(66);`,
    `ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS quarantined BOOLEAN DEFAULT FALSE;`,
    `ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS quarantine_reason TEXT;`,
    `ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS quarantined_at TIMESTAMP;`,
    `CREATE INDEX IF NOT EXISTS idx_withdrawals_l2_block ON withdrawals(l2_block_number);`,
    `CREATE INDEX IF NOT EXISTS idx_withdrawals_quarantined ON withdrawals(quarantined);`,
    `CREATE INDEX IF NOT EXISTS idx_batches_submitted ON batches(submitted);`,
    `ALTER TABLE batches ADD COLUMN IF NOT EXISTS pre_state_root VARCHAR(66);`,
    `ALTER TABLE batches ADD COLUMN IF NOT EXISTS post_state_root VARCHAR(66);`,
    `ALTER TABLE batches ADD COLUMN IF NOT EXISTS withdrawals_root VARCHAR(66);`,
    `ALTER TABLE batches ADD COLUMN IF NOT EXISTS wire_hash VARCHAR(66);`,
    `ALTER TABLE batches ADD COLUMN IF NOT EXISTS wire_size BIGINT;`,
    `CREATE INDEX IF NOT EXISTS idx_batch_withdrawals_batch_position ON batch_withdrawals(batch_number, position);`,
    `
    CREATE TABLE IF NOT EXISTS batch_artifacts (
      batch_number BIGINT PRIMARY KEY REFERENCES batches(batch_number) ON DELETE CASCADE,
      wire_hash VARCHAR(66) NOT NULL,
      wire_size BIGINT NOT NULL,
      codec_version INTEGER NOT NULL DEFAULT 1,
      codec_source VARCHAR(32) NOT NULL,
      raw_data BYTEA NOT NULL,
      compression_algorithm VARCHAR(32),
      compressed_data BYTEA,
      compressed_size BIGINT,
      compression_ratio DOUBLE PRECISION,
      created_at TIMESTAMP DEFAULT NOW()
    );
    `,
    `CREATE INDEX IF NOT EXISTS idx_batch_artifacts_wire_hash ON batch_artifacts(wire_hash);`,
    `
    CREATE TABLE IF NOT EXISTS blob_tx_lifecycle (
      batch_number BIGINT PRIMARY KEY,
      state VARCHAR(32) NOT NULL,
      signer_address VARCHAR(42),
      nonce BIGINT,
      tx_hash VARCHAR(66),
      replacement_tx_hash VARCHAR(66),
      blob_versioned_hashes JSONB,
      da_commitment VARCHAR(66),
      da_data_hash VARCHAR(66),
      da_byte_size BIGINT,
      attempts INTEGER DEFAULT 0,
      failure_reason TEXT,
      l1_block_number BIGINT,
      confirmations INTEGER,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    );
    `,
    `CREATE INDEX IF NOT EXISTS idx_blob_tx_lifecycle_state ON blob_tx_lifecycle(state);`,
    `CREATE INDEX IF NOT EXISTS idx_blob_tx_lifecycle_tx_hash ON blob_tx_lifecycle(tx_hash);`,
    `
    CREATE TABLE IF NOT EXISTS batch_fee_shadow_accounting (
      batch_number BIGINT PRIMARY KEY,
      l1_tx_hash VARCHAR(66),
      l1_gas_used NUMERIC(78,0),
      l1_effective_gas_price NUMERIC(78,0),
      l1_execution_fee_wei NUMERIC(78,0),
      l1_blob_gas_used NUMERIC(78,0),
      l1_blob_gas_price NUMERIC(78,0),
      l1_blob_fee_wei NUMERIC(78,0),
      l1_total_fee_wei NUMERIC(78,0),
      tx_count INTEGER,
      withdrawal_count INTEGER,
      wire_size BIGINT,
      compressed_size BIGINT,
      l2_fee_charged_wei NUMERIC(78,0),
      fee_delta_wei NUMERIC(78,0),
      da_mode VARCHAR(16),
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    );
    `,
    `CREATE INDEX IF NOT EXISTS idx_batch_fee_shadow_da_mode ON batch_fee_shadow_accounting(da_mode);`,
    `
    CREATE TABLE IF NOT EXISTS l1_origin_derivation_state (
      singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
      activation_l1_block BIGINT NOT NULL,
      activation_l1_parent_hash VARCHAR(66) NOT NULL,
      last_scanned_l1_block BIGINT NOT NULL,
      last_scanned_l1_block_hash VARCHAR(66) NOT NULL,
      last_deposit_source JSONB,
      included_deposit_source JSONB,
      discovered_forced_tail BIGINT NOT NULL,
      included_forced_head BIGINT NOT NULL,
      updated_at TIMESTAMP DEFAULT NOW(),
      CHECK (discovered_forced_tail >= included_forced_head)
    );
    `,
    `ALTER TABLE l1_origin_derivation_state ADD COLUMN IF NOT EXISTS included_deposit_source JSONB;`,
    `
    CREATE TABLE IF NOT EXISTS l1_origin_events (
      id BIGSERIAL PRIMARY KEY,
      source_hash VARCHAR(66) UNIQUE NOT NULL,
      kind VARCHAR(16) NOT NULL CHECK (kind IN ('deposit', 'forced')),
      l1_block_number BIGINT NOT NULL,
      l1_block_hash VARCHAR(66) NOT NULL,
      l1_transaction_index INTEGER NOT NULL,
      l1_transaction_hash VARCHAR(66) NOT NULL,
      l1_log_index INTEGER NOT NULL,
      queue_index BIGINT,
      gas_limit BIGINT NOT NULL CHECK (gas_limit > 0),
      raw_transaction BYTEA NOT NULL,
      transaction_hash VARCHAR(66) UNIQUE NOT NULL,
      record_json JSONB NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'DISCOVERED'
        CHECK (status IN ('DISCOVERED', 'PREPARED', 'INCLUDED')),
      prepared_l2_block BIGINT,
      included_l2_block BIGINT,
      included_l2_block_hash VARCHAR(66),
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW(),
      UNIQUE (l1_block_number, l1_transaction_index, l1_log_index),
      CHECK ((kind = 'forced' AND queue_index IS NOT NULL) OR (kind = 'deposit' AND queue_index IS NULL))
    );
    `,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_l1_origin_forced_queue ON l1_origin_events(queue_index) WHERE kind = 'forced';`,
    `CREATE INDEX IF NOT EXISTS idx_l1_origin_pending_order ON l1_origin_events(status, kind, l1_block_number, l1_transaction_index, l1_log_index);`,
    `CREATE INDEX IF NOT EXISTS idx_l1_origin_prepared_block ON l1_origin_events(prepared_l2_block) WHERE status = 'PREPARED';`,
    `
    CREATE TABLE IF NOT EXISTS l2_origin_blocks (
      l2_block_number BIGINT PRIMARY KEY,
      status VARCHAR(16) NOT NULL CHECK (status IN ('PREPARED', 'INCLUDED')),
      l2_block_hash VARCHAR(66) UNIQUE,
      l1_origin_number BIGINT NOT NULL,
      l1_origin_hash VARCHAR(66) NOT NULL,
      raw_transactions JSONB NOT NULL,
      transaction_hashes JSONB NOT NULL,
      deposits JSONB NOT NULL,
      forced_calls JSONB NOT NULL,
      no_tx_pool BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT NOW(),
      included_at TIMESTAMP,
      CHECK ((status = 'PREPARED' AND l2_block_hash IS NULL) OR (status = 'INCLUDED' AND l2_block_hash IS NOT NULL))
    );
    `,
    `CREATE INDEX IF NOT EXISTS idx_l2_origin_blocks_l1_origin ON l2_origin_blocks(l1_origin_number);`,
    `ALTER TABLE l2_origin_blocks ADD COLUMN IF NOT EXISTS raw_transactions JSONB NOT NULL DEFAULT '[]'::jsonb;`,
    `ALTER TABLE l2_origin_blocks ADD COLUMN IF NOT EXISTS no_tx_pool BOOLEAN NOT NULL DEFAULT FALSE;`,
    `ALTER TABLE l2_origin_blocks ADD COLUMN IF NOT EXISTS consensus_context JSONB;`,
    `
    CREATE TABLE IF NOT EXISTS candidate_batch_submissions (
      epoch_id VARCHAR(64) NOT NULL,
      batch_number BIGINT NOT NULL CHECK (batch_number > 0),
      l2_start_block BIGINT NOT NULL,
      l2_end_block BIGINT NOT NULL CHECK (l2_end_block >= l2_start_block),
      status VARCHAR(16) NOT NULL CHECK (status IN ('BUILT','CONFIRMED','VERIFIED','FAILED')),
      header_hash VARCHAR(66) NOT NULL,
      header_json JSONB NOT NULL,
      output_root VARCHAR(66) NOT NULL,
      submit_calldata TEXT NOT NULL,
      codec_hash VARCHAR(66) NOT NULL,
      codec_size BIGINT NOT NULL CHECK (codec_size > 0),
      compressed_hash VARCHAR(66) NOT NULL,
      compressed_size BIGINT NOT NULL CHECK (compressed_size > 0),
      blob_versioned_hashes JSONB NOT NULL,
      artifact_manifest_hash VARCHAR(66),
      l1_tx_hash VARCHAR(66),
      l1_block_number BIGINT,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW(),
      PRIMARY KEY (epoch_id, batch_number),
      UNIQUE (epoch_id, header_hash),
      UNIQUE (epoch_id, l2_start_block),
      UNIQUE (epoch_id, l2_end_block)
    );
    `,
    `CREATE INDEX IF NOT EXISTS idx_candidate_batches_status ON candidate_batch_submissions(epoch_id,status,batch_number);`,
    `
    CREATE TABLE IF NOT EXISTS candidate_batch_artifacts (
      epoch_id VARCHAR(64) NOT NULL,
      batch_number BIGINT NOT NULL,
      codec_version INTEGER NOT NULL CHECK (codec_version = 3),
      compression_version INTEGER NOT NULL CHECK (compression_version = 1),
      codec_data BYTEA NOT NULL,
      codec_canonical_json JSONB NOT NULL,
      compressed_data BYTEA NOT NULL,
      compression_algorithm VARCHAR(16) NOT NULL CHECK (compression_algorithm = 'zstd'),
      created_at TIMESTAMP DEFAULT NOW(),
      PRIMARY KEY (epoch_id,batch_number),
      FOREIGN KEY (epoch_id,batch_number)
        REFERENCES candidate_batch_submissions(epoch_id,batch_number) ON DELETE RESTRICT
    );
    `,
    `
    CREATE TABLE IF NOT EXISTS candidate_blob_tx_lifecycle (
      epoch_id VARCHAR(64) NOT NULL,
      batch_number BIGINT NOT NULL,
      state VARCHAR(32) NOT NULL CHECK (state IN (
        'CREATED','SIGNED','SENT','MINED','CONFIRMED','VERIFIED','FAILED_RETRYABLE','FAILED_FATAL'
      )),
      signer_address VARCHAR(42),
      nonce BIGINT,
      tx_hash VARCHAR(66),
      replacement_tx_hash VARCHAR(66),
      raw_signed_transaction BYTEA,
      transaction_request JSONB,
      blob_versioned_hashes JSONB NOT NULL DEFAULT '[]'::jsonb,
      da_commitment VARCHAR(66),
      da_data_hash VARCHAR(66),
      da_byte_size BIGINT,
      header_hash VARCHAR(66),
      attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
      failure_code VARCHAR(64),
      failure_reason TEXT,
      l1_block_number BIGINT,
      l1_block_hash VARCHAR(66),
      confirmations INTEGER NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
      verification JSONB,
      first_sent_at TIMESTAMP,
      last_broadcast_at TIMESTAMP,
      verified_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW(),
      PRIMARY KEY (epoch_id,batch_number),
      FOREIGN KEY (epoch_id,batch_number)
        REFERENCES candidate_batch_submissions(epoch_id,batch_number) ON DELETE RESTRICT
    );
    `,
    `CREATE INDEX IF NOT EXISTS idx_candidate_blob_lifecycle_state ON candidate_blob_tx_lifecycle(epoch_id,state,batch_number);`,
    `CREATE INDEX IF NOT EXISTS idx_candidate_blob_lifecycle_tx ON candidate_blob_tx_lifecycle(tx_hash);`,
    `
    CREATE TABLE IF NOT EXISTS candidate_batch_fit_checks (
      epoch_id VARCHAR(64) NOT NULL,
      batch_number BIGINT NOT NULL CHECK (batch_number > 0),
      l2_start_block BIGINT NOT NULL CHECK (l2_start_block > 0),
      l2_end_block BIGINT NOT NULL CHECK (l2_end_block >= l2_start_block),
      block_hash VARCHAR(66) NOT NULL,
      config_version BIGINT NOT NULL CHECK (config_version > 0),
      config_hash VARCHAR(66) NOT NULL,
      header_hash VARCHAR(66) NOT NULL,
      codec_hash VARCHAR(66) NOT NULL,
      compressed_hash VARCHAR(66) NOT NULL,
      codec_size BIGINT NOT NULL CHECK (codec_size > 0),
      compressed_size BIGINT NOT NULL CHECK (compressed_size > 0),
      blob_count INTEGER NOT NULL CHECK (blob_count BETWEEN 1 AND 6),
      canonicalized BOOLEAN NOT NULL DEFAULT FALSE,
      canonicalized_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW(),
      PRIMARY KEY (epoch_id,batch_number,l2_end_block),
      UNIQUE (epoch_id,l2_end_block),
      UNIQUE (epoch_id,block_hash),
      CHECK (
        (canonicalized AND canonicalized_at IS NOT NULL)
        OR (NOT canonicalized AND canonicalized_at IS NULL)
      )
    );
    `,
    `CREATE INDEX IF NOT EXISTS idx_candidate_fit_checks_block ON candidate_batch_fit_checks(epoch_id,l2_end_block);`,
    `CREATE INDEX IF NOT EXISTS idx_candidate_fit_checks_canonical ON candidate_batch_fit_checks(epoch_id,batch_number,canonicalized,l2_end_block);`,
    `
    CREATE TABLE IF NOT EXISTS candidate_batch_seals (
      epoch_id VARCHAR(64) NOT NULL,
      batch_number BIGINT NOT NULL CHECK (batch_number > 0),
      l2_start_block BIGINT NOT NULL CHECK (l2_start_block > 0),
      l2_end_block BIGINT NOT NULL CHECK (l2_end_block >= l2_start_block),
      config_version BIGINT NOT NULL CHECK (config_version > 0),
      config_hash VARCHAR(66) NOT NULL,
      reason VARCHAR(64) NOT NULL,
      expected_header_hash VARCHAR(66) NOT NULL,
      expected_codec_hash VARCHAR(66) NOT NULL,
      expected_compressed_hash VARCHAR(66) NOT NULL,
      expected_codec_size BIGINT NOT NULL CHECK (expected_codec_size > 0),
      expected_compressed_size BIGINT NOT NULL CHECK (expected_compressed_size > 0),
      expected_blob_count INTEGER NOT NULL CHECK (expected_blob_count BETWEEN 1 AND 6),
      released_at TIMESTAMP,
      release_l1_tx_hash VARCHAR(66),
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW(),
      PRIMARY KEY (epoch_id,batch_number),
      UNIQUE (epoch_id,l2_end_block),
      FOREIGN KEY (epoch_id,batch_number,l2_end_block)
        REFERENCES candidate_batch_fit_checks(epoch_id,batch_number,l2_end_block) ON DELETE RESTRICT,
      CHECK (
        (released_at IS NULL AND release_l1_tx_hash IS NULL)
        OR (released_at IS NOT NULL AND release_l1_tx_hash IS NOT NULL)
      )
    );
    `,
    `CREATE INDEX IF NOT EXISTS idx_candidate_batch_seals_unreleased ON candidate_batch_seals(epoch_id,l2_end_block) WHERE released_at IS NULL;`,
    `
    CREATE TABLE IF NOT EXISTS candidate_batch_fee_shadow (
      epoch_id VARCHAR(64) NOT NULL,
      batch_number BIGINT NOT NULL,
      l1_tx_hash VARCHAR(66) NOT NULL,
      l1_execution_fee_wei NUMERIC(78,0) NOT NULL,
      l1_blob_fee_wei NUMERIC(78,0) NOT NULL,
      l1_total_fee_wei NUMERIC(78,0) NOT NULL,
      transaction_count INTEGER NOT NULL,
      withdrawal_count INTEGER NOT NULL,
      codec_size BIGINT NOT NULL,
      compressed_size BIGINT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW(),
      PRIMARY KEY (epoch_id,batch_number),
      FOREIGN KEY (epoch_id,batch_number)
        REFERENCES candidate_batch_submissions(epoch_id,batch_number) ON DELETE RESTRICT
    );
    `,
  ];
  
  for (const migration of migrations) {
    try {
      await query(migration);
    } catch (error) {
      logger.error('Migration failed', { migration, error });
      throw error;
    }
  }
  
  logger.info('Database migrations completed');
}

export default {
  initDatabase,
  getPool,
  query,
  closeDatabase,
};
