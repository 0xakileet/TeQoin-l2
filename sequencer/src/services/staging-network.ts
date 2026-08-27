import { ethers } from 'ethers';

export const STAGING_NETWORK_IDENTITY_SCHEMA = 'teqoin.stagingNetworkIdentity.v1' as const;
export const STAGING_NETWORK_NAME = 'teqoin-private-testnet2' as const;
export const STAGING_L1_CHAIN_ID = 11_155_111n;
export const STAGING_L2_CHAIN_ID = 420_378n;
export const STAGING_NETWORK_ID = STAGING_L2_CHAIN_ID;
export const STAGING_ACTIVATION_L2_BLOCK = 0n;
export const STAGING_FIRST_RULE_L2_BLOCK = 1n;
export const STAGING_L2_BLOCK_GAS_LIMIT = 30_000_000n;
export const STAGING_L2_BLOCK_TIME_SECONDS = 5n;
export const STAGING_HEADER_VERSION = 5 as const;
export const STAGING_BATCH_CODEC_VERSION = 3 as const;
export const STAGING_BATCH_COMPRESSION_VERSION = 1 as const;
export const STAGING_REQUIRED_DA_MODE = 2 as const;

// Public bootstrap balances are part of the reviewed genesis allocation, not
// operational secrets. They are deliberately limited to the roles that must
// originate L2 transactions before the first canonical deposit is available.
export const STAGING_GENESIS_BALANCES_WEI = {
  deployer: 100_000_000_000_000_000_000n,
  sequencer: 10_000_000_000_000_000_000n,
  feeOracleUpdater: 100_000_000_000_000_000_000n,
} as const;

export const STAGING_OPERATIONAL_ADDRESSES = {
  deployer: '0x02daaBbe33886C02e070Ce545B39890c5477e2c6',
  sequencer: '0xb33614a9f1fdD6097989B46ee5472d6A455Fc92b',
  blobSubmitter: '0xfEC343366b15e0b2bA3CceEEFecd17309F00E6E0',
  withdrawalQueueRelayer: '0xc2EBb2819f59Af96a62Ba529352BB7248D40328c',
  withdrawalFinalizer: '0x4A7aB1C1Ae3FbE87f43C8Df582561E1d7930c076',
  feeOracleUpdater: '0xce50086F431ca68249D765Fb508b09714A732AC2',
  watcher: '0xb2611Ad1Fd1228464C7F6fC0C2CFb05a870672C1',
  checkpointSigner: '0x7B2b9Daa55c53eD1EF58cD95F35654b4d14AaD67',
  manifestSigner: '0x7D6D21c52C9837C0d8E8Fe9641709D823798229f',
} as const;

export const STAGING_OWNER_SAFE_SIGNERS = [
  '0x94Ea92eB9667D09b42177334cBdF68bc5eAc88B1',
  '0x927Dc135b7B8Fd06fBf8d41EFb9E6355bD80A968',
  '0x963A0Eb3358A448076cDcdcCD36F4f5A3bccF693',
] as const;

export const STAGING_GUARDIAN_SAFE_SIGNERS = [
  '0xB06ddB8Ceb5402887D8754A452B5A86419C22446',
  '0x0a346a08A730f3E0B6c708D5175cB52BB8056894',
  '0x0431c519dCc34bc7d4291D225F411429f00b288D',
] as const;

export interface StagingNetworkIdentity {
  schema: typeof STAGING_NETWORK_IDENTITY_SCHEMA;
  name: typeof STAGING_NETWORK_NAME;
  l1ChainId: string;
  l2ChainId: string;
  networkId: string;
  activationL2Block: string;
  firstRuleL2Block: string;
  l2BlockGasLimit: string;
  l2BlockTimeSeconds: string;
  headerVersion: typeof STAGING_HEADER_VERSION;
  batchCodecVersion: typeof STAGING_BATCH_CODEC_VERSION;
  batchCompressionVersion: typeof STAGING_BATCH_COMPRESSION_VERSION;
  requiredDaMode: typeof STAGING_REQUIRED_DA_MODE;
  operationalAddresses: typeof STAGING_OPERATIONAL_ADDRESSES;
  ownerSafeSigners: readonly string[];
  guardianSafeSigners: readonly string[];
}

export function stagingNetworkIdentity(): StagingNetworkIdentity {
  return {
    schema: STAGING_NETWORK_IDENTITY_SCHEMA,
    name: STAGING_NETWORK_NAME,
    l1ChainId: STAGING_L1_CHAIN_ID.toString(),
    l2ChainId: STAGING_L2_CHAIN_ID.toString(),
    networkId: STAGING_NETWORK_ID.toString(),
    activationL2Block: STAGING_ACTIVATION_L2_BLOCK.toString(),
    firstRuleL2Block: STAGING_FIRST_RULE_L2_BLOCK.toString(),
    l2BlockGasLimit: STAGING_L2_BLOCK_GAS_LIMIT.toString(),
    l2BlockTimeSeconds: STAGING_L2_BLOCK_TIME_SECONDS.toString(),
    headerVersion: STAGING_HEADER_VERSION,
    batchCodecVersion: STAGING_BATCH_CODEC_VERSION,
    batchCompressionVersion: STAGING_BATCH_COMPRESSION_VERSION,
    requiredDaMode: STAGING_REQUIRED_DA_MODE,
    operationalAddresses: STAGING_OPERATIONAL_ADDRESSES,
    ownerSafeSigners: STAGING_OWNER_SAFE_SIGNERS,
    guardianSafeSigners: STAGING_GUARDIAN_SAFE_SIGNERS,
  };
}

export function validateStagingNetworkIdentity(value: StagingNetworkIdentity): void {
  const expected = stagingNetworkIdentity();
  for (const field of [
    'schema',
    'name',
    'l1ChainId',
    'l2ChainId',
    'networkId',
    'activationL2Block',
    'firstRuleL2Block',
    'l2BlockGasLimit',
    'l2BlockTimeSeconds',
    'headerVersion',
    'batchCodecVersion',
    'batchCompressionVersion',
    'requiredDaMode',
  ] as const) {
    if (value[field] !== expected[field]) throw new Error(`Staging network identity mismatch: ${field}`);
  }

  const actualOperational = Object.entries(value.operationalAddresses);
  if (actualOperational.length !== Object.keys(expected.operationalAddresses).length) {
    throw new Error('Staging operational role set is incomplete');
  }
  for (const [role, expectedAddress] of Object.entries(expected.operationalAddresses)) {
    const actual = value.operationalAddresses[role as keyof typeof expected.operationalAddresses];
    requireSameAddress(actual, expectedAddress, `operationalAddresses.${role}`);
  }

  validateSignerSet(value.ownerSafeSigners, expected.ownerSafeSigners, 'ownerSafeSigners');
  validateSignerSet(value.guardianSafeSigners, expected.guardianSafeSigners, 'guardianSafeSigners');
  const allAddresses = [
    ...Object.values(value.operationalAddresses),
    ...value.ownerSafeSigners,
    ...value.guardianSafeSigners,
  ].map((address) => ethers.getAddress(address).toLowerCase());
  if (new Set(allAddresses).size !== allAddresses.length) {
    throw new Error('Staging identities must not reuse an address across roles');
  }
}

function validateSignerSet(actual: readonly string[], expected: readonly string[], field: string): void {
  if (actual.length !== 3 || actual.length !== expected.length) {
    throw new Error(`${field} must contain the frozen three-signer set`);
  }
  for (let i = 0; i < expected.length; i += 1) {
    requireSameAddress(actual[i], expected[i], `${field}[${i}]`);
  }
}

function requireSameAddress(actual: string, expected: string, field: string): void {
  if (!ethers.isAddress(actual) || ethers.getAddress(actual) !== ethers.getAddress(expected)) {
    throw new Error(`Staging network identity mismatch: ${field}`);
  }
}
