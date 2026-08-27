import { getClient, query } from '../connection';
import { BlockActivity } from '../../indexer/block-activity';

export interface NetworkStatsCounts {
  totalBlocks: number;
  totalTransactions: number;
  totalSendTransactions: number;
  totalErc20Transactions: number;
}

interface NetworkStatsRow {
  total_blocks: string;
  total_transactions: string;
  total_send_transactions: string;
  total_erc20_transactions: string;
}

export async function getNetworkStatsCounts(): Promise<NetworkStatsCounts> {
  const rows = await query<NetworkStatsRow>(`
    SELECT
      total_blocks::text,
      total_transactions::text,
      total_send_transactions::text,
      total_erc20_transactions::text
    FROM network_stats
    WHERE id = 1
  `);

  if (rows.length !== 1) {
    throw new Error('Persistent network statistics are not initialized');
  }

  return {
    totalBlocks: Number(rows[0].total_blocks),
    totalTransactions: Number(rows[0].total_transactions),
    totalSendTransactions: Number(rows[0].total_send_transactions),
    totalErc20Transactions: Number(rows[0].total_erc20_transactions),
  };
}

export async function recordBlockActivity(
  blockNumber: bigint,
  blockHash: string,
  activity: BlockActivity
): Promise<void> {
  const client = await getClient();

  try {
    await client.query('BEGIN');

    const totalsResult = await client.query<{
      baseline_through_block: string;
    }>(`
      SELECT baseline_through_block::text
      FROM network_stats
      WHERE id = 1
      FOR UPDATE
    `);

    if (totalsResult.rowCount !== 1) {
      throw new Error('Persistent network statistics are not initialized');
    }

    const baselineThroughBlock = BigInt(totalsResult.rows[0].baseline_through_block);
    if (blockNumber <= baselineThroughBlock) {
      await client.query('COMMIT');
      return;
    }

    const previousResult = await client.query<{
      transaction_count: number;
      native_send_transaction_count: number;
      erc20_transaction_count: number;
    }>(`
      SELECT
        transaction_count,
        native_send_transaction_count,
        erc20_transaction_count
      FROM indexed_block_stats
      WHERE block_number = $1
      FOR UPDATE
    `, [blockNumber.toString()]);

    const previous = previousResult.rows[0];

    await client.query(`
      INSERT INTO indexed_block_stats (
        block_number,
        block_hash,
        transaction_count,
        native_send_transaction_count,
        erc20_transaction_count,
        updated_at
      ) VALUES ($1, $2, $3, $4, $5, NOW())
      ON CONFLICT (block_number) DO UPDATE SET
        block_hash = EXCLUDED.block_hash,
        transaction_count = EXCLUDED.transaction_count,
        native_send_transaction_count = EXCLUDED.native_send_transaction_count,
        erc20_transaction_count = EXCLUDED.erc20_transaction_count,
        updated_at = NOW()
    `, [
      blockNumber.toString(),
      blockHash,
      activity.transactionCount,
      activity.nativeSendTransactionCount,
      activity.erc20TransactionCount,
    ]);

    const blockDelta = previous ? 0 : 1;
    const transactionDelta = activity.transactionCount - (previous?.transaction_count || 0);
    const nativeSendDelta =
      activity.nativeSendTransactionCount - (previous?.native_send_transaction_count || 0);
    const erc20Delta = activity.erc20TransactionCount - (previous?.erc20_transaction_count || 0);

    await client.query(`
      UPDATE network_stats
      SET
        total_blocks = total_blocks + $1,
        total_transactions = total_transactions + $2,
        total_send_transactions = total_send_transactions + $3,
        total_erc20_transactions = total_erc20_transactions + $4,
        updated_at = NOW()
      WHERE id = 1
    `, [blockDelta, transactionDelta, nativeSendDelta, erc20Delta]);

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
