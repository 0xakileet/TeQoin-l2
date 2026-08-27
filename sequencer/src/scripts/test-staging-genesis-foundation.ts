import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ethers } from 'ethers';
import {
  STAGING_GENESIS_SCHEMA,
  STAGING_GENESIS_EXPECTED_ACCOUNT_COUNT,
  STAGING_L2_INITIAL_BASE_FEE,
  STAGING_L2_SYSTEM_DEPLOYMENT_COUNT,
  StagingGenesisAccount,
  AssembleStagingGenesisInput,
  assembleStagingGenesis,
  canonicalStagingGenesisJson,
  predictStagingL2SystemAddresses,
  validateStagingGenesis,
} from '../services/staging-genesis';
import { TEQOIN_REPLAY_REGISTRY_ADDRESS } from '../services/testnet-hardfork-checkpoint';
import {
  STAGING_GENESIS_BALANCES_WEI,
  STAGING_L2_CHAIN_ID,
  STAGING_OPERATIONAL_ADDRESSES,
} from '../services/staging-network';

let scenarios = 0;

function scenario(name: string, fn: () => void): void {
  fn();
  scenarios += 1;
  process.stdout.write(`ok - ${name}\n`);
}

function rejects(name: string, fn: () => void, pattern: RegExp): void {
  assert.throws(fn, pattern, name);
  scenarios += 1;
  process.stdout.write(`ok - ${name}\n`);
}

function main(): void {
  const addresses = predictStagingL2SystemAddresses();
  const input = () => ({
    exportedAlloc: validAlloc(addresses),
    timestamp: 1_800_000_000n,
    extraData: `0x${Buffer.from('TeQoin testnet2', 'utf8').toString('hex')}`,
  });

  scenario('staging L2 system addresses are fixed by deployer nonce zero', () => {
    assert.equal(addresses.l2TokenFactory, ethers.getCreateAddress({
      from: STAGING_OPERATIONAL_ADDRESSES.deployer,
      nonce: 0,
    }));
    assert.equal(addresses.l1GasPriceOracle, ethers.getCreateAddress({
      from: STAGING_OPERATIONAL_ADDRESSES.deployer,
      nonce: 3,
    }));
  });
  scenario('published deterministic address plan matches both CREATE sequences', () => {
    const plan = JSON.parse(readFileSync(
      resolve('docs/staging/STAGING_DETERMINISTIC_ADDRESS_PLAN_20260826.json'),
      'utf8',
    )) as {
      deployer: string;
      l1CreateSequence: Array<{ nonce: number; address: string }>;
      l2BootstrapCreateSequence: Array<{ nonce: number; address: string }>;
    };
    assert.equal(ethers.getAddress(plan.deployer), ethers.getAddress(STAGING_OPERATIONAL_ADDRESSES.deployer));
    assert.equal(plan.l1CreateSequence.length, 16);
    assert.equal(plan.l2BootstrapCreateSequence.length, STAGING_L2_SYSTEM_DEPLOYMENT_COUNT);
    for (const entry of [...plan.l1CreateSequence, ...plan.l2BootstrapCreateSequence]) {
      assert.equal(
        ethers.getAddress(entry.address),
        ethers.getCreateAddress({ from: plan.deployer, nonce: entry.nonce }),
      );
    }
  });
  scenario('valid exported bootstrap state assembles a genesis-active chain', () => {
    const genesis = assembleStagingGenesis(input());
    validateStagingGenesis(genesis);
    assert.equal(genesis._teqoin.schema, STAGING_GENESIS_SCHEMA);
    assert.equal(genesis.config.chainId, Number(STAGING_L2_CHAIN_ID));
    assert.equal(genesis.config.teqoinL1OriginBlock, 0);
    assert.equal(genesis.config.teqoinL1FeeBlock, 0);
    assert.equal(BigInt(genesis.baseFeePerGas), STAGING_L2_INITIAL_BASE_FEE);
    assert.equal(genesis.alloc[TEQOIN_REPLAY_REGISTRY_ADDRESS.toLowerCase()].nonce, '0x1');
    assert.equal(Object.keys(genesis.alloc).length, STAGING_GENESIS_EXPECTED_ACCOUNT_COUNT);
    assert.equal(
      BigInt(genesis.alloc[STAGING_OPERATIONAL_ADDRESSES.deployer.toLowerCase()].balance!),
      STAGING_GENESIS_BALANCES_WEI.deployer,
    );
  });
  scenario('canonical staging genesis output is deterministic', () => {
    const first = canonicalStagingGenesisJson(assembleStagingGenesis(input()));
    const reversed = input();
    reversed.exportedAlloc = Object.fromEntries(Object.entries(reversed.exportedAlloc).reverse());
    const second = canonicalStagingGenesisJson(assembleStagingGenesis(reversed));
    assert.equal(first, second);
  });
  rejects('wrong system deployment order is rejected', () => {
    const candidate: AssembleStagingGenesisInput = input();
    candidate.systemContracts = { ...addresses, l2Bridge: addresses.l2TokenFactory };
    assembleStagingGenesis(candidate);
  }, /systemContracts.l2Bridge/);
  rejects('missing system contract code is rejected', () => {
    const candidate = input();
    candidate.exportedAlloc[addresses.l2Bridge.toLowerCase()].code = '0x';
    assembleStagingGenesis(candidate);
  }, /l2Bridge has no runtime code/);
  rejects('bootstrap deployer nonce drift is rejected', () => {
    const candidate = input();
    candidate.exportedAlloc[STAGING_OPERATIONAL_ADDRESSES.deployer.toLowerCase()].nonce = '0x3';
    assembleStagingGenesis(candidate);
  }, /deployer nonce must be 4/);
  rejects('replay registry state cannot be overwritten', () => {
    const candidate = input();
    candidate.exportedAlloc[TEQOIN_REPLAY_REGISTRY_ADDRESS.toLowerCase()] = {
      nonce: '0x2', balance: '0x0', code: '0x', storage: {},
    };
    assembleStagingGenesis(candidate);
  }, /replay registry must have zero balance and nonce one/);
  rejects('secret-like alloc fields are rejected', () => {
    const candidate = input() as ReturnType<typeof input> & { exportedAlloc: Record<string, any> };
    candidate.exportedAlloc[STAGING_OPERATIONAL_ADDRESSES.deployer.toLowerCase()].privateKey = 'not-a-real-key';
    assembleStagingGenesis(candidate);
  }, /Secret-like field/);
  rejects('oversized extra data is rejected', () => assembleStagingGenesis({
    ...input(),
    extraData: `0x${'11'.repeat(33)}`,
  }), /exceeds 32 bytes/);
  rejects('non-positive timestamp is rejected', () => assembleStagingGenesis({
    ...input(),
    timestamp: 0n,
  }), /positive safe integer/);
  rejects('unexpected allocation is rejected', () => {
    const candidate = input();
    candidate.exportedAlloc['0x0000000000000000000000000000000000001234'] = { balance: '0x1' };
    assembleStagingGenesis(candidate);
  }, /exactly 8 accounts|Unexpected staging genesis allocation/);
  rejects('bootstrap balance drift is rejected', () => {
    const candidate = input();
    candidate.exportedAlloc[STAGING_OPERATIONAL_ADDRESSES.sequencer.toLowerCase()].balance = '0x1';
    assembleStagingGenesis(candidate);
  }, /sequencer balance or nonce mismatch/);

  console.log(JSON.stringify({ ok: true, scenarios }, null, 2));
}

function validAlloc(addresses: ReturnType<typeof predictStagingL2SystemAddresses>): Record<string, StagingGenesisAccount> {
  const code = '0x60006000f3';
  return {
    [STAGING_OPERATIONAL_ADDRESSES.deployer.toLowerCase()]: {
      nonce: `0x${STAGING_L2_SYSTEM_DEPLOYMENT_COUNT.toString(16)}`,
      balance: `0x${STAGING_GENESIS_BALANCES_WEI.deployer.toString(16)}`,
    },
    [STAGING_OPERATIONAL_ADDRESSES.sequencer.toLowerCase()]: {
      nonce: '0x0',
      balance: `0x${STAGING_GENESIS_BALANCES_WEI.sequencer.toString(16)}`,
      code: '0x',
      storage: {},
    },
    [STAGING_OPERATIONAL_ADDRESSES.feeOracleUpdater.toLowerCase()]: {
      nonce: '0x0',
      balance: `0x${STAGING_GENESIS_BALANCES_WEI.feeOracleUpdater.toString(16)}`,
      code: '0x',
      storage: {},
    },
    [addresses.l2TokenFactory.toLowerCase()]: { nonce: '0x1', balance: '0x0', code, storage: {} },
    [addresses.l2MessagePasser.toLowerCase()]: { nonce: '0x1', balance: '0x0', code, storage: {} },
    [addresses.l2Bridge.toLowerCase()]: { nonce: '0x1', balance: '0x0', code, storage: {} },
    [addresses.l1GasPriceOracle.toLowerCase()]: { nonce: '0x1', balance: '0x0', code, storage: {} },
  };
}

main();
