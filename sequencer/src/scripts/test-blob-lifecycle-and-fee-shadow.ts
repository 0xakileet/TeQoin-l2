import * as dotenv from 'dotenv';
import { initDatabase, query, closeDatabase } from '../database/connection';
import { saveBatch, saveBatchFeeShadowAccounting, upsertBlobTxLifecycle } from '../database/models';

dotenv.config();

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL) throw new Error('Missing DATABASE_URL');
  await initDatabase(process.env.DATABASE_URL);
  const batchNumber = BigInt(process.env.TEST_BLOB_LIFECYCLE_BATCH || '900000001');

  await query('DELETE FROM blob_tx_lifecycle WHERE batch_number = $1', [batchNumber.toString()]);
  await query('DELETE FROM batch_fee_shadow_accounting WHERE batch_number = $1', [batchNumber.toString()]);
  await query('DELETE FROM batches WHERE batch_number = $1', [batchNumber.toString()]);

  await saveBatch({
    batchNumber,
    l2StartBlock: batchNumber * 100n - 99n,
    l2EndBlock: batchNumber * 100n,
    stateRoot: '0x' + '11'.repeat(32),
    preStateRoot: '0x' + '10'.repeat(32),
    postStateRoot: '0x' + '11'.repeat(32),
    transactionsRoot: '0x' + '22'.repeat(32),
    withdrawalsRoot: '0x' + '33'.repeat(32),
    wireHash: '0x' + '44'.repeat(32),
    wireSize: 12345,
    submitted: false,
  });

  const common = {
    batchNumber,
    signerAddress: '0x0000000000000000000000000000000000000001',
    blobVersionedHashes: ['0x' + '01'.repeat(32)],
    daCommitment: '0x' + '02'.repeat(32),
    daDataHash: '0x' + '03'.repeat(32),
    daByteSize: 12345,
  };

  for (const state of ['CREATED', 'SIGNED', 'SENT', 'MINED', 'CONFIRMED', 'VERIFIED']) {
    await upsertBlobTxLifecycle({
      ...common,
      state,
      txHash: state === 'CREATED' || state === 'SIGNED' ? null : '0x' + 'aa'.repeat(32),
      l1BlockNumber: state === 'MINED' || state === 'CONFIRMED' || state === 'VERIFIED' ? 123n : null,
      confirmations: state === 'CONFIRMED' || state === 'VERIFIED' ? 1 : null,
      attempts: 1,
    });
  }

  let row = (await query('SELECT * FROM blob_tx_lifecycle WHERE batch_number = $1', [batchNumber.toString()])).rows[0];
  if (row.state !== 'VERIFIED') throw new Error(`expected VERIFIED, got ${row.state}`);

  await upsertBlobTxLifecycle({
    batchNumber,
    state: 'FAILED_RETRYABLE',
    failureReason: 'simulated dropped tx',
    attempts: 2,
  });
  row = (await query('SELECT * FROM blob_tx_lifecycle WHERE batch_number = $1', [batchNumber.toString()])).rows[0];
  if (row.state !== 'FAILED_RETRYABLE') throw new Error(`expected FAILED_RETRYABLE, got ${row.state}`);
  if (Number(row.attempts) !== 2) throw new Error(`expected attempts=2, got ${row.attempts}`);

  await saveBatchFeeShadowAccounting({
    batchNumber,
    l1TxHash: '0x' + 'bb'.repeat(32),
    l1GasUsed: 1000n,
    l1EffectiveGasPrice: 20n,
    l1ExecutionFeeWei: 20_000n,
    l1BlobGasUsed: 3000n,
    l1BlobGasPrice: 5n,
    l1BlobFeeWei: 15_000n,
    l1TotalFeeWei: 35_000n,
    txCount: 7,
    withdrawalCount: 2,
    wireSize: 12345,
    compressedSize: 6789,
    daMode: 'blob',
  });
  const fee = (await query('SELECT * FROM batch_fee_shadow_accounting WHERE batch_number = $1', [batchNumber.toString()])).rows[0];
  if (fee.da_mode !== 'blob') throw new Error(`expected fee da_mode blob, got ${fee.da_mode}`);
  if (String(fee.l1_total_fee_wei) !== '35000') throw new Error(`expected total fee 35000, got ${fee.l1_total_fee_wei}`);

  await query('DELETE FROM blob_tx_lifecycle WHERE batch_number = $1', [batchNumber.toString()]);
  await query('DELETE FROM batch_fee_shadow_accounting WHERE batch_number = $1', [batchNumber.toString()]);
  await query('DELETE FROM batches WHERE batch_number = $1', [batchNumber.toString()]);

  console.log(JSON.stringify({ ok: true, batchNumber: batchNumber.toString(), lifecycleState: row.state, feeMode: fee.da_mode }, null, 2));
  await closeDatabase();
}

main().catch(async (error) => {
  console.error(error instanceof Error ? error.message : error);
  await closeDatabase().catch(() => undefined);
  process.exit(1);
});
