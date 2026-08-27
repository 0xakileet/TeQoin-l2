-- Fast lookup for Teqoin faucet event feed.
-- CONCURRENTLY keeps live log ingestion from being blocked on large tables.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_logs_faucet_claims
  ON logs (address, topic0, block_number DESC, log_index DESC);
