import { createHash } from 'crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import * as dotenv from 'dotenv';
import { ethers } from 'ethers';
import {
  STAGING_L2_SYSTEM_DEPLOYMENT_COUNT,
  StagingGenesisAccount,
  predictStagingL2SystemAddresses,
} from '../services/staging-genesis';
import {
  STAGING_GENESIS_BALANCES_WEI,
  STAGING_L2_CHAIN_ID,
  STAGING_OPERATIONAL_ADDRESSES,
} from '../services/staging-network';

dotenv.config();

interface AnvilAccount {
  nonce: number | string;
  balance: string;
  code: string;
  storage: Record<string, string>;
}

interface AnvilState {
  accounts: Record<string, AnvilAccount>;
  best_block_number: number;
  blocks: unknown[];
  transactions: unknown[];
}

interface DeploymentRecord {
  address: string;
  transactionHash: string;
  blockNumber: string;
  runtimeCodeHash: string;
}

interface BootstrapManifest {
  schema: string;
  chainId: string;
  deployer: string;
  deployerStartNonce: string;
  deployerFinalNonce: string;
  contracts: Record<string, DeploymentRecord>;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function main(): void {
  const statePath = resolve(required('STAGING_ANVIL_STATE_PATH'));
  const manifestPath = resolve(required('STAGING_L2_BOOTSTRAP_MANIFEST'));
  const outputPath = resolve(process.env.STAGING_BOOTSTRAP_ALLOC_PATH || 'deployments/staging/bootstrap-alloc.json');
  const state = JSON.parse(readFileSync(statePath, 'utf8')) as AnvilState;
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as BootstrapManifest;
  validateEnvelope(state, manifest);

  const alloc = normalizeAccounts(state.accounts);
  const expectedContracts = predictStagingL2SystemAddresses();
  const expectedInputAddresses = new Set([
    STAGING_OPERATIONAL_ADDRESSES.deployer,
    STAGING_OPERATIONAL_ADDRESSES.sequencer,
    STAGING_OPERATIONAL_ADDRESSES.feeOracleUpdater,
    ...Object.values(expectedContracts),
  ].map((address) => ethers.getAddress(address).toLowerCase()));
  if (Object.keys(alloc).length !== expectedInputAddresses.size) {
    throw new Error(`Bootstrap export contains unexpected account count ${Object.keys(alloc).length}`);
  }
  for (const address of Object.keys(alloc)) {
    if (!expectedInputAddresses.has(address)) throw new Error(`Unexpected bootstrap account ${address}`);
  }

  assertEoa(
    alloc,
    STAGING_OPERATIONAL_ADDRESSES.deployer,
    STAGING_GENESIS_BALANCES_WEI.deployer,
    BigInt(STAGING_L2_SYSTEM_DEPLOYMENT_COUNT),
    'deployer',
  );
  assertEoa(
    alloc,
    STAGING_OPERATIONAL_ADDRESSES.sequencer,
    STAGING_GENESIS_BALANCES_WEI.sequencer,
    0n,
    'sequencer',
  );
  assertEoa(
    alloc,
    STAGING_OPERATIONAL_ADDRESSES.feeOracleUpdater,
    STAGING_GENESIS_BALANCES_WEI.feeOracleUpdater,
    0n,
    'feeOracleUpdater',
  );

  const manifestContracts = Object.values(manifest.contracts);
  if (manifestContracts.length !== STAGING_L2_SYSTEM_DEPLOYMENT_COUNT) {
    throw new Error('Bootstrap manifest must contain exactly four system contracts');
  }
  for (const [name, address] of Object.entries(expectedContracts)) {
    const record = manifest.contracts[name];
    if (!record) throw new Error(`Bootstrap manifest is missing ${name}`);
    requireAddress(record.address, address, `${name}.address`);
    const account = alloc[address.toLowerCase()];
    if (!account?.code || account.code === '0x') throw new Error(`${name} has no exported runtime code`);
    const actualCodeHash = ethers.keccak256(account.code).toLowerCase();
    if (actualCodeHash !== record.runtimeCodeHash.toLowerCase()) {
      throw new Error(`${name} runtime code hash mismatch`);
    }
    if (BigInt(account.balance ?? '0x0') !== 0n || BigInt(account.nonce ?? '0x0') !== 1n) {
      throw new Error(`${name} exported balance or nonce mismatch`);
    }
  }

  const output = `${JSON.stringify({
    schema: 'teqoin.stagingBootstrapAlloc.v1',
    chainId: STAGING_L2_CHAIN_ID.toString(),
    deploymentTransactions: manifestContracts.map((record) => record.transactionHash),
    alloc,
  }, null, 2)}\n`;
  writePublicJsonAtomic(outputPath, output);
  console.log(JSON.stringify({
    ok: true,
    output: outputPath,
    sha256: createHash('sha256').update(output).digest('hex'),
    accounts: Object.keys(alloc).length,
    deploymentTransactions: manifestContracts.length,
  }, null, 2));
}

function validateEnvelope(state: AnvilState, manifest: BootstrapManifest): void {
  if (!state || typeof state !== 'object' || !state.accounts || typeof state.accounts !== 'object') {
    throw new Error('Invalid Anvil state export');
  }
  const blockCount = Array.isArray(state.blocks) ? state.blocks.length : -1;
  const transactionCount = Array.isArray(state.transactions)
    ? state.transactions.length
    : state.transactions && typeof state.transactions === 'object'
      ? Object.keys(state.transactions).length
      : -1;
  if (
    state.best_block_number !== STAGING_L2_SYSTEM_DEPLOYMENT_COUNT
    || blockCount !== STAGING_L2_SYSTEM_DEPLOYMENT_COUNT + 1
    || transactionCount !== STAGING_L2_SYSTEM_DEPLOYMENT_COUNT
  ) {
    throw new Error(
      `Anvil bootstrap must contain exactly four deployment blocks and transactions `
      + `(bestBlock=${String(state.best_block_number)} blocks=${blockCount} transactions=${transactionCount})`,
    );
  }
  if (manifest.schema !== 'teqoin.stagingL2BootstrapDeployment.v1') {
    throw new Error('Unsupported staging L2 bootstrap manifest');
  }
  if (BigInt(manifest.chainId) !== STAGING_L2_CHAIN_ID) throw new Error('Bootstrap manifest chain mismatch');
  requireAddress(manifest.deployer, STAGING_OPERATIONAL_ADDRESSES.deployer, 'manifest.deployer');
  if (manifest.deployerStartNonce !== '0' || manifest.deployerFinalNonce !== '4') {
    throw new Error('Bootstrap manifest nonce range mismatch');
  }
}

function normalizeAccounts(input: Record<string, AnvilAccount>): Record<string, StagingGenesisAccount> {
  const output: Record<string, StagingGenesisAccount> = {};
  for (const [rawAddress, raw] of Object.entries(input)) {
    const address = ethers.getAddress(rawAddress).toLowerCase();
    if (output[address]) throw new Error(`Duplicate bootstrap account ${address}`);
    if (!raw || typeof raw !== 'object' || !ethers.isHexString(raw.balance) || !ethers.isHexString(raw.code)) {
      throw new Error(`Malformed bootstrap account ${address}`);
    }
    if (address === ethers.ZeroAddress) {
      const emptyCoinbase = BigInt(raw.balance) === 0n
        && BigInt(raw.nonce) === 0n
        && normalizeHex(raw.code) === '0x'
        && Object.keys(raw.storage ?? {}).length === 0;
      if (!emptyCoinbase) throw new Error('Anvil zero-address coinbase unexpectedly contains state');
      continue;
    }
    const storage: Record<string, string> = {};
    for (const [rawSlot, rawValue] of Object.entries(raw.storage ?? {})) {
      storage[ethers.zeroPadValue(rawSlot, 32).toLowerCase()] = ethers.zeroPadValue(rawValue, 32).toLowerCase();
    }
    output[address] = {
      balance: ethers.toQuantity(BigInt(raw.balance)),
      nonce: ethers.toQuantity(BigInt(raw.nonce)),
      code: normalizeHex(raw.code),
      storage: Object.fromEntries(Object.entries(storage).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    };
  }
  return Object.fromEntries(Object.entries(output).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function assertEoa(
  alloc: Record<string, StagingGenesisAccount>,
  rawAddress: string,
  expectedBalance: bigint,
  expectedNonce: bigint,
  name: string,
): void {
  const account = alloc[ethers.getAddress(rawAddress).toLowerCase()];
  if (!account) throw new Error(`Bootstrap export is missing ${name}`);
  if (
    BigInt(account.balance ?? '0x0') !== expectedBalance
    || BigInt(account.nonce ?? '0x0') !== expectedNonce
    || account.code !== '0x'
    || Object.keys(account.storage ?? {}).length !== 0
  ) throw new Error(`Bootstrap ${name} state mismatch`);
}

function requireAddress(actual: string, expected: string, field: string): void {
  if (!ethers.isAddress(actual) || ethers.getAddress(actual) !== ethers.getAddress(expected)) {
    throw new Error(`${field} mismatch`);
  }
}

function normalizeHex(value: string): string {
  if (value === '0x' || value === '0x0') return '0x';
  const raw = value.slice(2);
  return `0x${raw.length % 2 === 0 ? raw : `0${raw}`}`.toLowerCase();
}

function writePublicJsonAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, content, { mode: 0o644 });
  renameSync(temporary, path);
  chmodSync(path, 0o644);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
