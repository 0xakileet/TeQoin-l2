-- Dashboard statistics must be O(1). Scanning the all-chain transactions/logs
-- tables caused multi-gigabyte temp spills and made the public API unhealthy.
CREATE TABLE IF NOT EXISTS public.network_stats (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  baseline_through_block BIGINT NOT NULL,
  total_blocks BIGINT NOT NULL CHECK (total_blocks >= 0),
  total_transactions BIGINT NOT NULL CHECK (total_transactions >= 0),
  total_send_transactions BIGINT NOT NULL CHECK (total_send_transactions >= 0),
  total_erc20_transactions BIGINT NOT NULL CHECK (total_erc20_transactions >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.indexed_block_stats (
  block_number BIGINT PRIMARY KEY REFERENCES public.blocks(number) ON DELETE CASCADE,
  block_hash VARCHAR(66) NOT NULL,
  transaction_count INTEGER NOT NULL CHECK (transaction_count >= 0),
  native_send_transaction_count INTEGER NOT NULL CHECK (native_send_transaction_count >= 0),
  erc20_transaction_count INTEGER NOT NULL CHECK (erc20_transaction_count >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- This one-time baseline uses only bounded sequential/index scans and avoids the
-- historical transaction-to-log join that exhausted temp_file_limit. ERC-20
-- totals cover logs present in the hot database at migration time; the exact
-- retired-log archive remains available for an offline historical reconciliation.
INSERT INTO public.network_stats (
  id,
  baseline_through_block,
  total_blocks,
  total_transactions,
  total_send_transactions,
  total_erc20_transactions
)
SELECT
  1,
  COALESCE((SELECT value::bigint FROM public.indexer_state WHERE key = 'last_indexed_block'), 0),
  (SELECT COUNT(*)::bigint FROM public.blocks),
  (SELECT COALESCE(SUM(transaction_count), 0)::bigint FROM public.blocks),
  (SELECT COUNT(*)::bigint FROM public.transactions WHERE value <> 0),
  (
    SELECT COUNT(DISTINCT transaction_hash)::bigint
    FROM public.logs
    WHERE topic0 = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
  )
ON CONFLICT (id) DO NOTHING;
