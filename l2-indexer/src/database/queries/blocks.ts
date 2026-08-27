import { getClient, query } from '../connection';
import { Block } from '../../types';

export async function insertBlock(block: Block): Promise<void> {
  const client = await getClient();

  try {
    await client.query('BEGIN');

    const existing = await client.query<{ transaction_count: number }>(
      'SELECT transaction_count FROM blocks WHERE number = $1 FOR UPDATE',
      [block.number.toString()]
    );

    const oldTransactionCount = existing.rows[0]?.transaction_count ?? 0;
    const isNewBlock = existing.rowCount === 0;

    const text = `
      INSERT INTO blocks (number, hash, parent_hash, timestamp, miner, gas_used, gas_limit, transaction_count, extra_data, base_fee_per_gas)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (number) DO UPDATE SET
        hash = EXCLUDED.hash,
        parent_hash = EXCLUDED.parent_hash,
        timestamp = EXCLUDED.timestamp,
        miner = EXCLUDED.miner,
        gas_used = EXCLUDED.gas_used,
        gas_limit = EXCLUDED.gas_limit,
        transaction_count = EXCLUDED.transaction_count,
        extra_data = EXCLUDED.extra_data,
        base_fee_per_gas = EXCLUDED.base_fee_per_gas
    `;

    await client.query(text, [
      block.number.toString(),
      block.hash,
      block.parentHash,
      block.timestamp.toString(),
      block.miner,
      block.gasUsed.toString(),
      block.gasLimit.toString(),
      block.transactionCount,
      block.extraData,
      block.baseFeePerGas?.toString() || null,
    ]);

    const transactionDelta = BigInt(block.transactionCount - oldTransactionCount);
    const blockDelta = isNewBlock ? 1n : 0n;

    if (blockDelta !== 0n || transactionDelta !== 0n) {
      await client.query(
        `
          INSERT INTO indexer_state (key, value, updated_at)
          VALUES
            ('total_blocks_exact', $1, NOW()),
            ('total_transactions_exact', $2, NOW())
          ON CONFLICT (key) DO UPDATE SET
            value = (indexer_state.value::bigint + EXCLUDED.value::bigint)::text,
            updated_at = NOW()
        `,
        [blockDelta.toString(), transactionDelta.toString()]
      );
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function getBlock(numberOrHash: string | bigint): Promise<Block | null> {
  const isHash = typeof numberOrHash === 'string' && numberOrHash.startsWith('0x');

  const text = isHash
    ? 'SELECT * FROM blocks WHERE hash = $1'
    : 'SELECT * FROM blocks WHERE number = $1';

  const params = [isHash ? numberOrHash : numberOrHash.toString()];
  const rows = await query<any>(text, params);

  if (rows.length === 0) return null;

  return rowToBlock(rows[0]);
}

export async function getLatestBlock(): Promise<Block | null> {
  const text = 'SELECT * FROM blocks ORDER BY number DESC LIMIT 1';
  const rows = await query<any>(text);

  if (rows.length === 0) return null;

  return rowToBlock(rows[0]);
}

export async function getLatestBlocks(limit: number = 20): Promise<Block[]> {
  const text = `
    SELECT * FROM blocks
    ORDER BY number DESC
    LIMIT $1
  `;
  const rows = await query<any>(text, [limit]);
  return rows.map(rowToBlock);
}

export async function getBlockCount(): Promise<number> {
  const text = 'SELECT COUNT(*)::int as count FROM blocks';
  const rows = await query<{ count: number }>(text);
  return rows[0].count;
}

export async function deleteBlocksAfter(blockNumber: bigint): Promise<void> {
  const text = 'DELETE FROM blocks WHERE number > $1';
  await query(text, [blockNumber.toString()]);
  await refreshExactBlockTotals();
}

export async function refreshExactBlockTotals(): Promise<void> {
  await query(`
    WITH totals AS (
      SELECT
        COUNT(*)::bigint AS total_blocks,
        COALESCE(SUM(transaction_count), 0)::bigint AS total_transactions
      FROM blocks
    )
    INSERT INTO indexer_state (key, value, updated_at)
    SELECT key, value, NOW()
    FROM totals,
    LATERAL (
      VALUES
        ('total_blocks_exact', total_blocks::text),
        ('total_transactions_exact', total_transactions::text)
    ) AS v(key, value)
    ON CONFLICT (key) DO UPDATE SET
      value = EXCLUDED.value,
      updated_at = NOW()
  `);
}

function rowToBlock(row: any): Block {
  return {
    number: BigInt(row.number),
    hash: row.hash,
    parentHash: row.parent_hash,
    timestamp: BigInt(row.timestamp),
    miner: row.miner,
    gasUsed: BigInt(row.gas_used),
    gasLimit: BigInt(row.gas_limit),
    transactionCount: row.transaction_count,
    extraData: row.extra_data ?? null,
    baseFeePerGas: row.base_fee_per_gas !== null ? BigInt(row.base_fee_per_gas) : null,
  };
}
