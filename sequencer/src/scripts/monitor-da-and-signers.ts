import * as dotenv from 'dotenv';
import { ethers } from 'ethers';
import { Pool } from 'pg';

dotenv.config();

const ABI = ['function getBatchDACommitment(uint256) view returns (uint8,bytes32,bytes32,uint256)'];

function splitKeys(value?: string): string[] {
  return (value || '').split(',').map((v) => v.trim()).filter(Boolean);
}

async function main(): Promise<void> {
  const l1Provider = new ethers.JsonRpcProvider(process.env.L1_RPC_URL);
  const keys = [
    ...splitKeys(process.env.L1_BATCH_PRIVATE_KEYS),
    ...splitKeys(process.env.L1_WITHDRAWAL_QUEUE_PRIVATE_KEYS),
    ...splitKeys(process.env.L1_WITHDRAWAL_FINALIZER_PRIVATE_KEYS),
    ...splitKeys(process.env.L1_GAS_PRICE_ORACLE_UPDATER_PRIVATE_KEY),
  ];
  const uniqueAddresses = [...new Set(keys.map((key) => new ethers.Wallet(key).address.toLowerCase()))];
  const balanceWarningEth = Number(process.env.SIGNER_BALANCE_WARNING_ETH || '2');
  const balanceCriticalEth = Number(process.env.SIGNER_BALANCE_CRITICAL_ETH || '0.5');

  const signerBalances = [];
  for (const address of uniqueAddresses) {
    const balance = await l1Provider.getBalance(address);
    const eth = Number(ethers.formatEther(balance));
    signerBalances.push({
      address,
      eth,
      status: eth < balanceCriticalEth ? 'critical' : eth < balanceWarningEth ? 'warning' : 'ok',
    });
  }

  let blobLifecycleSummary: any[] = [];
  let daMismatches: any[] = [];
  if (process.env.DATABASE_URL) {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    try {
      blobLifecycleSummary = (await pool.query(
        `SELECT state, COUNT(*)::int AS count FROM blob_tx_lifecycle GROUP BY state ORDER BY state`
      )).rows;

      if (process.env.L1_DIAMOND_ADDRESS) {
        const diamond = new ethers.Contract(process.env.L1_DIAMOND_ADDRESS, ABI, l1Provider);
        const rows = (await pool.query(
          `SELECT batch_number, da_commitment, da_data_hash, da_byte_size, tx_hash
           FROM blob_tx_lifecycle
           WHERE state IN ('CONFIRMED','VERIFIED')
           ORDER BY updated_at DESC
           LIMIT 25`
        )).rows;
        for (const row of rows) {
          const [mode, commitment, hash, size] = await diamond.getBatchDACommitment(BigInt(row.batch_number));
          if (
            Number(mode) !== 2 ||
            commitment.toLowerCase() !== String(row.da_commitment).toLowerCase() ||
            hash.toLowerCase() !== String(row.da_data_hash).toLowerCase() ||
            size.toString() !== String(row.da_byte_size)
          ) {
            daMismatches.push({
              batchNumber: row.batch_number,
              txHash: row.tx_hash,
              db: { commitment: row.da_commitment, hash: row.da_data_hash, size: row.da_byte_size },
              onchain: { mode: Number(mode), commitment, hash, size: size.toString() },
            });
          }
        }
      }
    } finally {
      await pool.end();
    }
  }

  console.log(JSON.stringify({
    checkedAt: new Date().toISOString(),
    signerBalances,
    blobLifecycleSummary,
    daMismatches,
    alerts: {
      lowSignerBalances: signerBalances.filter((s) => s.status !== 'ok'),
      daMismatchCount: daMismatches.length,
    },
  }, null, 2));

  if (signerBalances.some((s) => s.status === 'critical') || daMismatches.length > 0) {
    process.exitCode = 2;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
