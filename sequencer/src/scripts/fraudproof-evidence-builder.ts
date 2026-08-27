import * as dotenv from 'dotenv';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { Pool } from 'pg';
import { FraudProofOverwatchService } from '../services/fraudproof-overwatch.service';

dotenv.config();

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function arg(name: string, fallback: string): string {
  const prefix = `${name}=`;
  return process.argv.slice(2).find((entry) => entry.startsWith(prefix))?.slice(prefix.length) || fallback;
}

async function main(): Promise<void> {
  const recentBatches = Math.max(1, Number(arg('--recent-batches', '5')));
  const outDir = arg('--out-dir', '/data/TeQoin/fraudproof-evidence');
  mkdirSync(outDir, { recursive: true });

  const pool = new Pool({ connectionString: requireEnv('DATABASE_URL'), max: 4, connectionTimeoutMillis: 10_000 });
  try {
    const service = new FraudProofOverwatchService(pool, {
      l1RpcUrl: requireEnv('L1_RPC_URL'),
      l2RpcUrl: requireEnv('L2_RPC_URL'),
      diamondAddress: requireEnv('L1_DIAMOND_ADDRESS'),
      recentBatches,
    });

    const report = await service.runOnce();
    const evidence = {
      generatedAt: new Date().toISOString(),
      chain: 'teqoin-testnet',
      kind: 'fraudproof-overwatch-evidence-v1',
      summary: {
        ok: report.ok,
        l1BlockNumber: report.l1BlockNumber,
        l2Head: report.l2Head,
        latestL1Batch: report.latestL1Batch,
        latestSubmittedL2Block: report.latestSubmittedL2Block,
        criticalFindings: report.findings.filter((finding) => finding.severity === 'critical').length,
        warningFindings: report.findings.filter((finding) => finding.severity === 'warning').length,
      },
      report,
      actionableFindings: report.findings.filter((finding) => finding.severity !== 'ok'),
      note: 'This package is challenger-bot input evidence. It proves commitment/root/artifact disagreement, but it is not yet a full EVM execution trace proof.',
    };

    const file = join(outDir, `evidence_${Date.now()}_batch_${report.latestL1Batch}.json`);
    writeFileSync(file, JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify({ file, summary: evidence.summary }, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
