import * as dotenv from 'dotenv';
import { Pool } from 'pg';
import { FraudProofOverwatchService } from '../services/fraudproof-overwatch.service';
import { logger } from '../utils/logger';

dotenv.config();

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function parseArgs(): { once: boolean; intervalMs: number; recentBatches: number; failOnCritical: boolean; json: boolean } {
  const args = new Set(process.argv.slice(2));
  const getValue = (name: string, fallback: string) => {
    const prefix = `${name}=`;
    const found = process.argv.slice(2).find((arg) => arg.startsWith(prefix));
    return found ? found.slice(prefix.length) : fallback;
  };
  return {
    once: args.has('--once') || !args.has('--watch'),
    intervalMs: Number(getValue('--interval-ms', process.env.FRAUDPROOF_OVERWATCH_INTERVAL_MS || '60000')),
    recentBatches: Number(getValue('--recent-batches', process.env.FRAUDPROOF_OVERWATCH_RECENT_BATCHES || '3')),
    failOnCritical: args.has('--fail-on-critical'),
    json: args.has('--json'),
  };
}

async function main(): Promise<void> {
  const options = parseArgs();
  const pool = new Pool({ connectionString: requireEnv('DATABASE_URL'), max: 4, connectionTimeoutMillis: 10_000 });
  const service = new FraudProofOverwatchService(pool, {
    l1RpcUrl: requireEnv('L1_RPC_URL'),
    l2RpcUrl: requireEnv('L2_RPC_URL'),
    diamondAddress: requireEnv('L1_DIAMOND_ADDRESS'),
    recentBatches: Math.max(1, options.recentBatches),
  });

  const run = async () => {
    const report = await service.runOnce();
    const critical = report.findings.filter((finding) => finding.severity === 'critical').length;
    const warnings = report.findings.filter((finding) => finding.severity === 'warning').length;
    logger.info('[FRAUDPROOF-OVERWATCH] report', {
      ok: report.ok,
      l1BlockNumber: report.l1BlockNumber,
      l2Head: report.l2Head,
      latestL1Batch: report.latestL1Batch,
      latestSubmittedL2Block: report.latestSubmittedL2Block,
      batchLagBlocks: report.batchLagBlocks,
      checkedBatches: report.checkedBatches,
      critical,
      warnings,
      compression: report.compression || null,
    });
    if (options.once || options.json) {
      console.log(JSON.stringify(report, null, 2));
    }
    if (options.failOnCritical && critical > 0) process.exitCode = 2;
  };

  try {
    await run();
    if (options.once) {
      await pool.end();
      return;
    }
    setInterval(() => void run().catch((error) => logger.error('[FRAUDPROOF-OVERWATCH] run failed', { error })), options.intervalMs);
  } catch (error) {
    await pool.end();
    throw error;
  }
}

main().catch((error) => {
  logger.error('[FRAUDPROOF-OVERWATCH] fatal', { error });
  console.error(error);
  process.exit(1);
});
