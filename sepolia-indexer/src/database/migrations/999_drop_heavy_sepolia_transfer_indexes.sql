-- Sepolia indexer storage guardrail:
-- These two generic ERC20 transfer topic indexes consume >120GB on Sepolia.
-- Sepolia history is used mainly for bridge/L1 tx lookup, not global token holder scans.
-- Keep tx/address/block indexes; drop these to prevent root disk exhaustion.
DROP INDEX IF EXISTS idx_logs_transfer_topic1;
DROP INDEX IF EXISTS idx_logs_transfer_topic2;
