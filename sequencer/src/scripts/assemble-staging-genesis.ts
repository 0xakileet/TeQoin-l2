import { createHash } from 'crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import * as dotenv from 'dotenv';
import {
  StagingGenesisAccount,
  StagingL2SystemAddresses,
  assembleStagingGenesis,
  canonicalStagingGenesisJson,
} from '../services/staging-genesis';

dotenv.config();

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function main(): void {
  const inputPath = resolve(required('STAGING_BOOTSTRAP_ALLOC_PATH'));
  const outputPath = resolve(process.env.STAGING_GENESIS_OUTPUT || 'deployments/staging/genesis.json');
  const parsed = JSON.parse(readFileSync(inputPath, 'utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('STAGING_BOOTSTRAP_ALLOC_PATH must contain a JSON object');
  }
  const root = parsed as Record<string, unknown>;
  const exportedAlloc = root.alloc && typeof root.alloc === 'object' && !Array.isArray(root.alloc)
    ? root.alloc as Record<string, StagingGenesisAccount>
    : root as Record<string, StagingGenesisAccount>;
  const systemContracts = process.env.STAGING_L2_SYSTEM_CONTRACTS_JSON?.trim()
    ? JSON.parse(process.env.STAGING_L2_SYSTEM_CONTRACTS_JSON) as StagingL2SystemAddresses
    : undefined;
  const extraData = process.env.STAGING_GENESIS_EXTRA_DATA?.trim()
    || `0x${Buffer.from('TeQoin private testnet2 v1', 'utf8').toString('hex')}`;
  const genesis = assembleStagingGenesis({
    exportedAlloc,
    timestamp: BigInt(required('STAGING_GENESIS_TIMESTAMP')),
    extraData,
    systemContracts,
  });
  const output = canonicalStagingGenesisJson(genesis);
  mkdirSync(dirname(outputPath), { recursive: true });
  const temporary = `${outputPath}.tmp-${process.pid}`;
  writeFileSync(temporary, output, { mode: 0o644 });
  renameSync(temporary, outputPath);
  chmodSync(outputPath, 0o644);

  console.log(JSON.stringify({
    ok: true,
    output: outputPath,
    sha256: createHash('sha256').update(output).digest('hex'),
    chainId: genesis._teqoin.l2ChainId,
    firstRuleL2Block: genesis._teqoin.firstRuleL2Block,
    allocAccounts: Object.keys(genesis.alloc).length,
    systemContracts: genesis._teqoin.systemContracts,
  }, null, 2));
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
