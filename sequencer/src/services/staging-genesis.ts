import { ethers } from 'ethers';
import {
  EMPTY_CODE_HASH,
  EMPTY_TRIE_ROOT,
  TEQOIN_REPLAY_REGISTRY_ADDRESS,
  sortForCanonicalJson,
} from './testnet-hardfork-checkpoint';
import {
  STAGING_BATCH_CODEC_VERSION,
  STAGING_BATCH_COMPRESSION_VERSION,
  STAGING_FIRST_RULE_L2_BLOCK,
  STAGING_GENESIS_BALANCES_WEI,
  STAGING_HEADER_VERSION,
  STAGING_L1_CHAIN_ID,
  STAGING_L2_BLOCK_GAS_LIMIT,
  STAGING_L2_CHAIN_ID,
  STAGING_NETWORK_ID,
  STAGING_OPERATIONAL_ADDRESSES,
  STAGING_REQUIRED_DA_MODE,
} from './staging-network';

export const STAGING_GENESIS_SCHEMA = 'teqoin.stagingGenesis.v1' as const;
export const STAGING_L2_DEPLOYER_START_NONCE = 0;
export const STAGING_L2_SYSTEM_DEPLOYMENT_COUNT = 4;
export const STAGING_L2_INITIAL_BASE_FEE = 1_000_000_000n;
export const STAGING_GENESIS_EXPECTED_ACCOUNT_COUNT = 8;

export interface StagingGenesisAccount {
  balance?: string;
  nonce?: string;
  code?: string;
  storage?: Record<string, string>;
}

export interface StagingL2SystemAddresses {
  l2TokenFactory: string;
  l2MessagePasser: string;
  l2Bridge: string;
  l1GasPriceOracle: string;
}

export interface StagingGenesisDocument {
  _teqoin: {
    schema: typeof STAGING_GENESIS_SCHEMA;
    l1ChainId: string;
    l2ChainId: string;
    firstRuleL2Block: string;
    headerVersion: typeof STAGING_HEADER_VERSION;
    batchCodecVersion: typeof STAGING_BATCH_CODEC_VERSION;
    batchCompressionVersion: typeof STAGING_BATCH_COMPRESSION_VERSION;
    requiredDaMode: typeof STAGING_REQUIRED_DA_MODE;
    systemContracts: StagingL2SystemAddresses;
  };
  config: Record<string, unknown> & {
    chainId: number;
    teqoinL1OriginBlock: number;
    teqoinL1FeeBlock: number;
    teqoinL1FeeOracle: string;
  };
  nonce: string;
  timestamp: string;
  extraData: string;
  gasLimit: string;
  difficulty: string;
  mixHash: string;
  coinbase: string;
  alloc: Record<string, StagingGenesisAccount>;
  number: string;
  gasUsed: string;
  parentHash: string;
  baseFeePerGas: string;
}

export interface AssembleStagingGenesisInput {
  exportedAlloc: Record<string, StagingGenesisAccount>;
  timestamp: bigint;
  extraData: string;
  systemContracts?: StagingL2SystemAddresses;
}

export function predictStagingL2SystemAddresses(
  deployer: string = STAGING_OPERATIONAL_ADDRESSES.deployer,
  startNonce: number = STAGING_L2_DEPLOYER_START_NONCE,
): StagingL2SystemAddresses {
  if (!ethers.isAddress(deployer)) throw new Error('Invalid staging L2 deployer address');
  if (!Number.isSafeInteger(startNonce) || startNonce < 0) throw new Error('Invalid staging L2 deployer nonce');
  return {
    l2TokenFactory: ethers.getCreateAddress({ from: deployer, nonce: startNonce }),
    l2MessagePasser: ethers.getCreateAddress({ from: deployer, nonce: startNonce + 1 }),
    l2Bridge: ethers.getCreateAddress({ from: deployer, nonce: startNonce + 2 }),
    l1GasPriceOracle: ethers.getCreateAddress({ from: deployer, nonce: startNonce + 3 }),
  };
}

export function assembleStagingGenesis(input: AssembleStagingGenesisInput): StagingGenesisDocument {
  if (input.timestamp <= 0n || input.timestamp > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('Staging genesis timestamp must be a positive safe integer');
  }
  requireExtraData(input.extraData);
  rejectSecretMaterial(input.exportedAlloc);
  const expectedContracts = predictStagingL2SystemAddresses();
  const suppliedContracts = input.systemContracts ?? expectedContracts;
  assertSystemAddresses(suppliedContracts, expectedContracts);

  const alloc = normalizeAlloc(input.exportedAlloc);
  reserveReplayRegistry(alloc);
  assertSystemContractAllocations(alloc, suppliedContracts);
  assertStagingDeployerNonce(alloc);

  const genesis: StagingGenesisDocument = {
    _teqoin: {
      schema: STAGING_GENESIS_SCHEMA,
      l1ChainId: STAGING_L1_CHAIN_ID.toString(),
      l2ChainId: STAGING_L2_CHAIN_ID.toString(),
      firstRuleL2Block: STAGING_FIRST_RULE_L2_BLOCK.toString(),
      headerVersion: STAGING_HEADER_VERSION,
      batchCodecVersion: STAGING_BATCH_CODEC_VERSION,
      batchCompressionVersion: STAGING_BATCH_COMPRESSION_VERSION,
      requiredDaMode: STAGING_REQUIRED_DA_MODE,
      systemContracts: suppliedContracts,
    },
    config: {
      chainId: Number(STAGING_L2_CHAIN_ID),
      homesteadBlock: 0,
      eip150Block: 0,
      eip155Block: 0,
      eip158Block: 0,
      byzantiumBlock: 0,
      constantinopleBlock: 0,
      petersburgBlock: 0,
      istanbulBlock: 0,
      berlinBlock: 0,
      londonBlock: 0,
      arrowGlacierBlock: 0,
      grayGlacierBlock: 0,
      terminalTotalDifficulty: 0,
      terminalTotalDifficultyPassed: true,
      shanghaiTime: 0,
      cancunTime: 0,
      teqoinL1OriginBlock: 0,
      teqoinL1FeeBlock: 0,
      teqoinL1FeeOracle: suppliedContracts.l1GasPriceOracle,
    },
    nonce: '0x0',
    timestamp: toQuantity(input.timestamp),
    extraData: input.extraData.toLowerCase(),
    gasLimit: toQuantity(STAGING_L2_BLOCK_GAS_LIMIT),
    difficulty: '0x0',
    mixHash: ethers.ZeroHash,
    coinbase: ethers.ZeroAddress,
    alloc,
    number: '0x0',
    gasUsed: '0x0',
    parentHash: ethers.ZeroHash,
    baseFeePerGas: toQuantity(STAGING_L2_INITIAL_BASE_FEE),
  };
  validateStagingGenesis(genesis);
  return sortForCanonicalJson(genesis) as StagingGenesisDocument;
}

export function validateStagingGenesis(genesis: StagingGenesisDocument): void {
  if (!genesis || typeof genesis !== 'object') throw new Error('Staging genesis must be an object');
  if (genesis._teqoin?.schema !== STAGING_GENESIS_SCHEMA) throw new Error('Unsupported staging genesis schema');
  if (
    genesis._teqoin.l1ChainId !== STAGING_L1_CHAIN_ID.toString()
    || genesis._teqoin.l2ChainId !== STAGING_L2_CHAIN_ID.toString()
    || genesis._teqoin.firstRuleL2Block !== STAGING_FIRST_RULE_L2_BLOCK.toString()
  ) throw new Error('Staging genesis chain identity mismatch');
  if (
    genesis._teqoin.headerVersion !== STAGING_HEADER_VERSION
    || genesis._teqoin.batchCodecVersion !== STAGING_BATCH_CODEC_VERSION
    || genesis._teqoin.batchCompressionVersion !== STAGING_BATCH_COMPRESSION_VERSION
    || genesis._teqoin.requiredDaMode !== STAGING_REQUIRED_DA_MODE
  ) throw new Error('Staging genesis consensus version mismatch');
  const expectedContracts = predictStagingL2SystemAddresses();
  assertSystemAddresses(genesis._teqoin.systemContracts, expectedContracts);

  if (BigInt(genesis.config.chainId) !== STAGING_L2_CHAIN_ID) throw new Error('Staging genesis chain ID mismatch');
  if (BigInt(genesis.config.teqoinL1OriginBlock) !== 0n) {
    throw new Error('Staging L1-origin rules must activate at genesis');
  }
  if (BigInt(genesis.config.teqoinL1FeeBlock) !== 0n) {
    throw new Error('Staging L1 fee accounting must activate at genesis');
  }
  requireSameAddress(
    genesis.config.teqoinL1FeeOracle,
    expectedContracts.l1GasPriceOracle,
    'config.teqoinL1FeeOracle',
  );
  for (const fork of [
    'homesteadBlock', 'eip150Block', 'eip155Block', 'eip158Block', 'byzantiumBlock',
    'constantinopleBlock', 'petersburgBlock', 'istanbulBlock', 'berlinBlock',
    'londonBlock', 'arrowGlacierBlock', 'grayGlacierBlock', 'shanghaiTime', 'cancunTime',
  ]) {
    if (BigInt(genesis.config[fork] as string | number) !== 0n) {
      throw new Error(`Staging genesis fork ${fork} must activate at genesis`);
    }
  }
  if (genesis.config.terminalTotalDifficultyPassed !== true) {
    throw new Error('Staging genesis must start post-merge');
  }
  if (BigInt(genesis.config.terminalTotalDifficulty as string | number) !== 0n) {
    throw new Error('Staging genesis terminal total difficulty must be zero');
  }

  if (
    parseQuantity(genesis.number) !== 0n
    || parseQuantity(genesis.gasUsed) !== 0n
    || genesis.parentHash.toLowerCase() !== ethers.ZeroHash
    || genesis.mixHash.toLowerCase() !== ethers.ZeroHash
    || genesis.coinbase.toLowerCase() !== ethers.ZeroAddress
  ) throw new Error('Staging genesis block-zero header is invalid');
  if (parseQuantity(genesis.timestamp) <= 0n) throw new Error('Staging genesis timestamp must be positive');
  if (parseQuantity(genesis.gasLimit) !== STAGING_L2_BLOCK_GAS_LIMIT) {
    throw new Error('Staging genesis gas limit differs from SystemConfig V4');
  }
  if (parseQuantity(genesis.baseFeePerGas) !== STAGING_L2_INITIAL_BASE_FEE) {
    throw new Error('Staging genesis initial base fee mismatch');
  }
  requireExtraData(genesis.extraData);
  rejectSecretMaterial(genesis);

  const normalized = normalizeAlloc(genesis.alloc);
  assertReplayRegistry(normalized);
  assertSystemContractAllocations(normalized, expectedContracts);
  assertStagingDeployerNonce(normalized);
  assertInitialAllocationPolicy(normalized, expectedContracts);
}

export function canonicalStagingGenesisJson(genesis: StagingGenesisDocument): string {
  validateStagingGenesis(genesis);
  return `${JSON.stringify(sortForCanonicalJson(genesis), null, 2)}\n`;
}

function normalizeAlloc(input: Record<string, StagingGenesisAccount>): Record<string, StagingGenesisAccount> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Exported alloc must be an object');
  const normalized: Record<string, StagingGenesisAccount> = {};
  for (const [rawAddress, rawAccount] of Object.entries(input)) {
    const address = normalizeAddress(rawAddress);
    if (normalized[address]) throw new Error(`Duplicate genesis allocation for ${address}`);
    if (!rawAccount || typeof rawAccount !== 'object' || Array.isArray(rawAccount)) {
      throw new Error(`Invalid genesis account ${address}`);
    }
    const account: StagingGenesisAccount = {};
    if (rawAccount.balance !== undefined) account.balance = toQuantity(parseQuantity(rawAccount.balance));
    if (rawAccount.nonce !== undefined) account.nonce = toQuantity(parseQuantity(rawAccount.nonce));
    if (rawAccount.code !== undefined) {
      if (!ethers.isHexString(rawAccount.code)) throw new Error(`Invalid code for ${address}`);
      account.code = normalizeEvenHex(rawAccount.code);
    }
    if (rawAccount.storage !== undefined) {
      if (!rawAccount.storage || typeof rawAccount.storage !== 'object' || Array.isArray(rawAccount.storage)) {
        throw new Error(`Invalid storage for ${address}`);
      }
      account.storage = {};
      for (const [slot, value] of Object.entries(rawAccount.storage)) {
        if (!ethers.isHexString(slot) || !ethers.isHexString(value)) {
          throw new Error(`Invalid storage entry for ${address}`);
        }
        account.storage[ethers.zeroPadValue(slot, 32).toLowerCase()] = ethers.zeroPadValue(value, 32).toLowerCase();
      }
      account.storage = sortForCanonicalJson(account.storage) as Record<string, string>;
    }
    normalized[address] = account;
  }
  return sortForCanonicalJson(normalized) as Record<string, StagingGenesisAccount>;
}

function reserveReplayRegistry(alloc: Record<string, StagingGenesisAccount>): void {
  const address = TEQOIN_REPLAY_REGISTRY_ADDRESS.toLowerCase();
  if (alloc[address]) {
    const candidate = { balance: '0x0', nonce: '0x1', code: '0x', storage: {}, ...alloc[address] };
    alloc[address] = candidate;
  } else {
    alloc[address] = { balance: '0x0', nonce: '0x1', code: '0x', storage: {} };
  }
  assertReplayRegistry(alloc);
}

function assertReplayRegistry(alloc: Record<string, StagingGenesisAccount>): void {
  const account = alloc[TEQOIN_REPLAY_REGISTRY_ADDRESS.toLowerCase()];
  if (!account) throw new Error('Staging genesis is missing the L1-origin replay registry');
  if (parseQuantity(account.balance ?? '0x0') !== 0n || parseQuantity(account.nonce ?? '0x0') !== 1n) {
    throw new Error('Staging replay registry must have zero balance and nonce one');
  }
  const code = account.code ?? '0x';
  const storage = account.storage ?? {};
  if (ethers.keccak256(normalizeEvenHex(code)).toLowerCase() !== EMPTY_CODE_HASH || Object.keys(storage).length !== 0) {
    throw new Error('Staging replay registry must have empty code and storage');
  }
  if (EMPTY_TRIE_ROOT !== ethers.keccak256('0x80').toLowerCase()) {
    throw new Error('Internal empty-trie constant mismatch');
  }
}

function assertSystemContractAllocations(
  alloc: Record<string, StagingGenesisAccount>,
  contracts: StagingL2SystemAddresses,
): void {
  for (const [name, address] of Object.entries(contracts)) {
    const account = alloc[address.toLowerCase()];
    if (!account) throw new Error(`Staging genesis is missing ${name} at ${address}`);
    if (!account.code || account.code === '0x' || ethers.keccak256(account.code) === EMPTY_CODE_HASH) {
      throw new Error(`Staging genesis ${name} has no runtime code`);
    }
    if (parseQuantity(account.balance ?? '0x0') !== 0n || parseQuantity(account.nonce ?? '0x0') !== 1n) {
      throw new Error(`Staging genesis ${name} must have zero balance and nonce one`);
    }
  }
}

function assertStagingDeployerNonce(alloc: Record<string, StagingGenesisAccount>): void {
  const deployer = alloc[STAGING_OPERATIONAL_ADDRESSES.deployer.toLowerCase()];
  if (!deployer) throw new Error('Staging genesis is missing the bootstrap deployer account');
  if (parseQuantity(deployer.nonce ?? '0x0') !== BigInt(STAGING_L2_SYSTEM_DEPLOYMENT_COUNT)) {
    throw new Error(`Staging deployer nonce must be ${STAGING_L2_SYSTEM_DEPLOYMENT_COUNT} after bootstrap`);
  }
}

function assertInitialAllocationPolicy(
  alloc: Record<string, StagingGenesisAccount>,
  contracts: StagingL2SystemAddresses,
): void {
  const expectedAddresses = new Set([
    STAGING_OPERATIONAL_ADDRESSES.deployer,
    STAGING_OPERATIONAL_ADDRESSES.sequencer,
    STAGING_OPERATIONAL_ADDRESSES.feeOracleUpdater,
    TEQOIN_REPLAY_REGISTRY_ADDRESS,
    ...Object.values(contracts),
  ].map((address) => ethers.getAddress(address).toLowerCase()));
  const actualAddresses = Object.keys(alloc);
  if (
    expectedAddresses.size !== STAGING_GENESIS_EXPECTED_ACCOUNT_COUNT
    || actualAddresses.length !== STAGING_GENESIS_EXPECTED_ACCOUNT_COUNT
  ) {
    throw new Error(
      `Staging genesis allocation must contain exactly ${STAGING_GENESIS_EXPECTED_ACCOUNT_COUNT} accounts`,
    );
  }
  for (const address of actualAddresses) {
    if (!expectedAddresses.has(address)) throw new Error(`Unexpected staging genesis allocation ${address}`);
  }

  assertBootstrapEoa(
    alloc,
    STAGING_OPERATIONAL_ADDRESSES.deployer,
    STAGING_GENESIS_BALANCES_WEI.deployer,
    BigInt(STAGING_L2_SYSTEM_DEPLOYMENT_COUNT),
    'deployer',
  );
  assertBootstrapEoa(
    alloc,
    STAGING_OPERATIONAL_ADDRESSES.sequencer,
    STAGING_GENESIS_BALANCES_WEI.sequencer,
    0n,
    'sequencer',
  );
  assertBootstrapEoa(
    alloc,
    STAGING_OPERATIONAL_ADDRESSES.feeOracleUpdater,
    STAGING_GENESIS_BALANCES_WEI.feeOracleUpdater,
    0n,
    'feeOracleUpdater',
  );
}

function assertBootstrapEoa(
  alloc: Record<string, StagingGenesisAccount>,
  rawAddress: string,
  expectedBalance: bigint,
  expectedNonce: bigint,
  name: string,
): void {
  const address = ethers.getAddress(rawAddress).toLowerCase();
  const account = alloc[address];
  if (!account) throw new Error(`Staging genesis is missing bootstrap ${name}`);
  if (
    parseQuantity(account.balance ?? '0x0') !== expectedBalance
    || parseQuantity(account.nonce ?? '0x0') !== expectedNonce
  ) {
    throw new Error(`Staging bootstrap ${name} balance or nonce mismatch`);
  }
  if (
    (account.code ?? '0x') !== '0x'
    || Object.keys(account.storage ?? {}).length !== 0
  ) {
    throw new Error(`Staging bootstrap ${name} must be an EOA allocation`);
  }
}

function assertSystemAddresses(actual: StagingL2SystemAddresses, expected: StagingL2SystemAddresses): void {
  for (const [name, expectedAddress] of Object.entries(expected)) {
    requireSameAddress(actual[name as keyof StagingL2SystemAddresses], expectedAddress, `systemContracts.${name}`);
  }
}

function requireSameAddress(actual: string, expected: string, field: string): void {
  if (!ethers.isAddress(actual) || ethers.getAddress(actual) !== ethers.getAddress(expected)) {
    throw new Error(`Staging address mismatch: ${field}`);
  }
}

function normalizeAddress(value: string): string {
  const prefixed = value.startsWith('0x') ? value : `0x${value}`;
  if (!ethers.isAddress(prefixed)) throw new Error(`Invalid genesis allocation address ${value}`);
  return ethers.getAddress(prefixed).toLowerCase();
}

function requireExtraData(value: string): void {
  if (!ethers.isHexString(value)) throw new Error('Staging genesis extraData must be hex');
  if (ethers.getBytes(value).length > 32) throw new Error('Staging genesis extraData exceeds 32 bytes');
}

function parseQuantity(value: string | number | bigint): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid genesis quantity ${value}`);
    return BigInt(value);
  }
  if (!/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(value)) throw new Error(`Invalid genesis quantity ${value}`);
  return BigInt(value);
}

function toQuantity(value: bigint): string {
  if (value < 0n) throw new Error('Genesis quantity cannot be negative');
  return `0x${value.toString(16)}`;
}

function normalizeEvenHex(value: string): string {
  if (!ethers.isHexString(value)) throw new Error(`Invalid hex value ${value}`);
  if (value === '0x' || value === '0x0') return '0x';
  const raw = value.slice(2);
  return `0x${raw.length % 2 === 0 ? raw : `0${raw}`}`.toLowerCase();
}

function rejectSecretMaterial(value: unknown, path = 'genesis'): void {
  if (!value || typeof value !== 'object') return;
  for (const [field, child] of Object.entries(value as Record<string, unknown>)) {
    const current = `${path}.${field}`;
    if (/(?:private.?key|secret.?key|mnemonic|seed.?phrase|password|jwt)/i.test(field)) {
      throw new Error(`Secret-like field is forbidden in staging genesis: ${current}`);
    }
    rejectSecretMaterial(child, current);
  }
}
