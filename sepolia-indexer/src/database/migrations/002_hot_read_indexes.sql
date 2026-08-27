-- Hot read indexes for explorer feeds, address history, bridge context, and event replay.
-- CONCURRENTLY avoids long write locks when applying this to the live testnet DB.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_txs_latest
  ON transactions(block_number DESC, transaction_index DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_txs_from_latest
  ON transactions(from_address, block_number DESC, transaction_index DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_txs_to_latest
  ON transactions(to_address, block_number DESC, transaction_index DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_txs_timestamp_latest
  ON transactions(timestamp DESC, block_number DESC, transaction_index DESC);

-- Removed for Sepolia storage safety: CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_logs_transfer_topic1
-- Removed for Sepolia storage safety:   ON logs(topic0, topic1, block_number DESC, log_index DESC);

-- Removed for Sepolia storage safety: CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_logs_transfer_topic2
-- Removed for Sepolia storage safety:   ON logs(topic0, topic2, block_number DESC, log_index DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_logs_tx_address
  ON logs(transaction_hash, address);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bridge_deposits_l1_tx
  ON bridge_deposits(l1_tx_hash);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bridge_deposits_l2_tx
  ON bridge_deposits(l2_tx_hash);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bridge_deposits_sort
  ON bridge_deposits((COALESCE(l1_timestamp, l2_timestamp, EXTRACT(EPOCH FROM updated_at)::bigint)) DESC, updated_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bridge_withdrawals_l1_tx
  ON bridge_withdrawals(l1_tx_hash);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bridge_withdrawals_l2_tx
  ON bridge_withdrawals(l2_tx_hash);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bridge_withdrawals_l1_queue_tx
  ON bridge_withdrawals(l1_queue_tx_hash);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bridge_withdrawals_l1_finalization_tx
  ON bridge_withdrawals(l1_finalization_tx_hash);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bridge_withdrawals_sort
  ON bridge_withdrawals((COALESCE(l2_timestamp, l1_timestamp, EXTRACT(EPOCH FROM updated_at)::bigint)) DESC, updated_at DESC);
