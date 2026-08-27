import { readFileSync } from 'fs';
import { ethers } from 'ethers';
import {
  EMPTY_CODE_HASH,
  EMPTY_TRIE_ROOT,
  GenesisActiveCheckpoint,
  TEQOIN_REPLAY_REGISTRY_ADDRESS,
  TESTNET_GENESIS_CHECKPOINT_SCHEMA,
  checkpointL2Anchor,
  sortForCanonicalJson,
  verifyCheckpoint,
} from './testnet-hardfork-checkpoint';
import {
  STAGING_L1_CHAIN_ID,
  STAGING_L2_CHAIN_ID,
  STAGING_NETWORK_ID,
  STAGING_NETWORK_NAME,
  STAGING_OPERATIONAL_ADDRESSES,
} from './staging-network';

export const STAGING_DEPLOYMENT_MANIFEST_SCHEMA = 'teqoin.stagingDeploymentManifest.v1' as const;
export const APPROVED_COMMITMENTS_SHA256 = '1d7c8ec531e5aa57f2db0604d4307704bf62821a0a1eb139e1eb7a3dd91ad1b5';
export const APPROVED_LIMITS_REVIEW_SHA256 = '24a743e74e1f18d013d652ab2c782c47b52a26698b2360631472c625fdec46e4';
export const PINNED_HELIOS_COMMIT = '204c998a927348e1c000a664f08d5b37b1b0d924';
export const PINNED_HELIOS_BINARY_SHA256 = '309a5f9c16bdfb871ecd6bf2469e02aa1c64a22afdbb5f8889af1628c7a9593b';

export const REQUIRED_STAGING_CONTRACTS = [
  'l1DiamondCutFacet',
  'l1DiamondLoupeFacet',
  'l1OwnershipFacet',
  'l1PauseFacet',
  'l1ForcedInclusionFacet',
  'l1SequencerFacet',
  'l1BridgeFacet',
  'l1DiamondInit',
  'l1SystemConfig',
  'l1Timelock',
  'l1UpgradeRegistry',
  'l1FeeVault',
  'l1EthEscrow',
  'l1Erc20Escrow',
  'l1TokenPairRegistry',
  'l1Diamond',
  'l1CannonDisputeGameFactory',
  'l1DisputeCoordinator',
  'l2TokenFactory',
  'l2MessagePasser',
  'l2Bridge',
  'l2L1GasPriceOracle',
] as const;

export interface StagingComponentIdentity {
  revision: string;
  artifactSha256: string;
}

export interface StagingDeploymentManifestUnsigned {
  schema: typeof STAGING_DEPLOYMENT_MANIFEST_SCHEMA;
  releaseId: string;
  network: {
    name: string;
    l1ChainId: string;
    l2ChainId: string;
    networkId: string;
    activationMode: 'genesis-active';
    activationL2Block: '0';
    firstRuleL2Block: '1';
    genesisBlockHash: string;
    genesisStateRoot: string;
    genesisFileSha256: string;
    replayRegistry: {
      address: typeof TEQOIN_REPLAY_REGISTRY_ADDRESS;
      nonce: '1';
      balance: '0';
      codeHash: string;
      storageRoot: string;
    };
  };
  specifications: {
    commitmentsSha256: string;
    limitsReviewSha256: string;
  };
  checkpoint: {
    schema: typeof TESTNET_GENESIS_CHECKPOINT_SCHEMA;
    manifestHash: string;
    signer: string;
  };
  components: {
    sequencer: StagingComponentIdentity;
    teqoinCore: StagingComponentIdentity;
    teqoinGeth: StagingComponentIdentity;
    contracts: StagingComponentIdentity;
    helios: StagingComponentIdentity;
  };
  contracts: Record<string, string>;
  contractCodeHashes: Record<string, string>;
  roles: {
    deployer: string;
    ownerSafe: string;
    guardianSafe: string;
    sequencer: string;
    blobSubmitter: string;
    withdrawalQueueRelayer: string;
    withdrawalFinalizer: string;
    feeOracleUpdater: string;
    watcher: string;
  };
  artifacts: Array<{
    name: string;
    path: string;
    sha256: string;
    required: true;
  }>;
  createdAt: string;
  signer: string;
}

export interface StagingDeploymentManifest extends StagingDeploymentManifestUnsigned {
  manifestHash: string;
  signature: string;
}

export function canonicalStagingManifestPayload(value: StagingDeploymentManifestUnsigned): string {
  return JSON.stringify(sortForCanonicalJson(value));
}

export function stagingManifestHash(value: StagingDeploymentManifestUnsigned): string {
  return ethers.keccak256(ethers.toUtf8Bytes(canonicalStagingManifestPayload(value))).toLowerCase();
}

export async function signStagingManifest(
  unsigned: StagingDeploymentManifestUnsigned,
  privateKey: string,
): Promise<StagingDeploymentManifest> {
  return signStagingManifestWithSigner(unsigned, new ethers.Wallet(privateKey));
}

export async function signStagingManifestWithSigner(
  unsigned: StagingDeploymentManifestUnsigned,
  wallet: ethers.Signer,
): Promise<StagingDeploymentManifest> {
  validateStagingManifestUnsigned(unsigned);
  if ((await wallet.getAddress()).toLowerCase() !== unsigned.signer.toLowerCase()) {
    throw new Error('Staging manifest signer does not match the signing key');
  }
  const manifestHash = stagingManifestHash(unsigned);
  return {
    ...unsigned,
    manifestHash,
    signature: await wallet.signMessage(ethers.getBytes(manifestHash)),
  };
}

export function verifyStagingManifest(
  manifest: StagingDeploymentManifest,
  expectedHash?: string,
): void {
  const { manifestHash, signature, ...unsigned } = manifest;
  validateStagingManifestUnsigned(unsigned);
  const actual = stagingManifestHash(unsigned);
  if (actual !== manifestHash.toLowerCase()) throw new Error('Staging manifest hash mismatch');
  if (expectedHash && actual !== expectedHash.toLowerCase()) throw new Error('Staging manifest pin mismatch');
  const recovered = ethers.verifyMessage(ethers.getBytes(actual), signature);
  if (recovered.toLowerCase() !== manifest.signer.toLowerCase()) {
    throw new Error('Staging manifest signature mismatch');
  }
}

export function loadAndVerifyStagingManifest(
  path: string,
  expectedHash?: string,
): StagingDeploymentManifest {
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as StagingDeploymentManifest;
  verifyStagingManifest(manifest, expectedHash);
  return manifest;
}

/** Pins release-document authority independently from self-declared fields. */
export function assertStagingReleaseSignerPolicy(
  manifest: StagingDeploymentManifestUnsigned,
): void {
  if (
    ethers.getAddress(manifest.signer)
    !== ethers.getAddress(STAGING_OPERATIONAL_ADDRESSES.manifestSigner)
  ) throw new Error('Staging manifest signer does not match the frozen release authority');
  if (
    ethers.getAddress(manifest.checkpoint.signer)
    !== ethers.getAddress(STAGING_OPERATIONAL_ADDRESSES.checkpointSigner)
  ) throw new Error('Staging checkpoint signer does not match the frozen checkpoint authority');
}

/** Cross-binds the two independently signed release documents. */
export function assertStagingCheckpointBinding(
  manifest: StagingDeploymentManifest,
  checkpoint: GenesisActiveCheckpoint,
): void {
  verifyStagingManifest(manifest);
  verifyCheckpoint(checkpoint, manifest.checkpoint.manifestHash);
  if (manifest.checkpoint.signer.toLowerCase() !== checkpoint.signer.toLowerCase()) {
    throw new Error('Staging manifest checkpoint signer mismatch');
  }
  const anchor = checkpointL2Anchor(checkpoint);
  if (anchor.mode !== 'genesis-active') throw new Error('Staging checkpoint is not genesis-active');
  if (anchor.l2ChainId !== BigInt(manifest.network.l2ChainId)) {
    throw new Error('Staging checkpoint L2 chain mismatch');
  }
  if (
    anchor.blockHash !== manifest.network.genesisBlockHash.toLowerCase()
    || anchor.stateRoot !== manifest.network.genesisStateRoot.toLowerCase()
  ) throw new Error('Staging checkpoint genesis anchor mismatch');
  if (
    checkpoint.genesisEpoch.genesisFileSha256.slice(2).toLowerCase()
      !== manifest.network.genesisFileSha256
  ) throw new Error('Staging checkpoint genesis file mismatch');
  const checkpointReplay = checkpoint.replayProtection;
  const manifestReplay = manifest.network.replayRegistry;
  if (
    checkpointReplay.address.toLowerCase() !== manifestReplay.address.toLowerCase()
    || checkpointReplay.nonce !== manifestReplay.nonce
    || checkpointReplay.balance !== manifestReplay.balance
    || checkpointReplay.codeHash.toLowerCase() !== manifestReplay.codeHash.toLowerCase()
    || checkpointReplay.storageRoot.toLowerCase() !== manifestReplay.storageRoot.toLowerCase()
  ) throw new Error('Staging checkpoint replay registry mismatch');
}

export interface StagingCodeRpc {
  send(method: string, params: unknown[]): Promise<unknown>;
}

export async function assertStagingContractCodePolicy(
  manifest: StagingDeploymentManifestUnsigned,
  l1Rpc: StagingCodeRpc,
  l2Rpc: StagingCodeRpc,
): Promise<void> {
  for (const [name, address] of Object.entries(manifest.contracts)) {
    const rpc = name.startsWith('l1') ? l1Rpc : l2Rpc;
    const raw = await rpc.send('eth_getCode', [address, 'latest']);
    if (typeof raw !== 'string' || !ethers.isHexString(raw)) {
      throw new Error(`Staging contract ${name} returned invalid account code`);
    }
    const code = raw.toLowerCase();
    if (code === '0x') throw new Error(`Staging contract ${name} has no deployed code`);
    if (/^0xef0100[0-9a-f]{40}$/.test(code)) {
      throw new Error(`Staging contract ${name} is an EIP-7702 delegation designator`);
    }
    const actualCodeHash = ethers.keccak256(code).toLowerCase();
    const expectedCodeHash = manifest.contractCodeHashes[name]?.toLowerCase();
    if (actualCodeHash !== expectedCodeHash) {
      throw new Error(
        `Staging contract ${name} code hash mismatch expected=${expectedCodeHash} actual=${actualCodeHash}`,
      );
    }
  }
}

/**
 * Release-time role policy. Signing roles must be EOAs and governance roles
 * must be deployed contracts. EIP-7702 delegation designators are rejected for
 * every role because they can silently replace either trust model.
 */
export async function assertStagingRoleCodePolicy(
  manifest: StagingDeploymentManifestUnsigned,
  rpc: StagingCodeRpc,
): Promise<void> {
  const contractRoles = new Set(['ownerSafe', 'guardianSafe']);
  for (const [role, address] of Object.entries(manifest.roles)) {
    const raw = await rpc.send('eth_getCode', [address, 'latest']);
    if (typeof raw !== 'string' || !ethers.isHexString(raw)) {
      throw new Error(`Staging role ${role} returned invalid account code`);
    }
    const code = raw.toLowerCase();
    if (/^0xef0100[0-9a-f]{40}$/.test(code)) {
      throw new Error(`Staging role ${role} uses forbidden EIP-7702 delegation`);
    }
    if (contractRoles.has(role) && code === '0x') {
      throw new Error(`Staging governance role ${role} is not a deployed contract`);
    }
    if (!contractRoles.has(role) && code !== '0x') {
      throw new Error(`Staging signing role ${role} must be an undelegated EOA`);
    }
  }
}

export function validateStagingManifestUnsigned(value: StagingDeploymentManifestUnsigned): void {
  if (value.schema !== STAGING_DEPLOYMENT_MANIFEST_SCHEMA) throw new Error('Unsupported staging manifest schema');
  requireSafeLabel(value.releaseId, 'releaseId');
  requireSafeLabel(value.network.name, 'network.name');
  const l1ChainId = canonicalPositiveUint(value.network.l1ChainId, 'network.l1ChainId');
  const l2ChainId = canonicalPositiveUint(value.network.l2ChainId, 'network.l2ChainId');
  const networkId = canonicalPositiveUint(value.network.networkId, 'network.networkId');
  if (value.network.name !== STAGING_NETWORK_NAME) throw new Error('Staging network name is not frozen');
  if (l1ChainId !== STAGING_L1_CHAIN_ID) throw new Error('Private testnet-2 manifest must settle to Sepolia');
  if (l2ChainId !== STAGING_L2_CHAIN_ID || networkId !== STAGING_NETWORK_ID) {
    throw new Error('Staging chain and network IDs do not match the frozen identity');
  }
  if (
    value.network.activationMode !== 'genesis-active'
    || value.network.activationL2Block !== '0'
    || value.network.firstRuleL2Block !== '1'
  ) throw new Error('Staging manifest must activate rules at genesis with block 1 first');
  requireBytes32(value.network.genesisBlockHash, 'network.genesisBlockHash');
  requireBytes32(value.network.genesisStateRoot, 'network.genesisStateRoot');
  requireSha256(value.network.genesisFileSha256, 'network.genesisFileSha256');
  validateReplayRegistry(value.network.replayRegistry);

  if (value.specifications.commitmentsSha256 !== APPROVED_COMMITMENTS_SHA256) {
    throw new Error('Staging manifest does not pin the approved commitments specification');
  }
  if (value.specifications.limitsReviewSha256 !== APPROVED_LIMITS_REVIEW_SHA256) {
    throw new Error('Staging manifest does not pin the approved limits review');
  }
  if (value.checkpoint.schema !== TESTNET_GENESIS_CHECKPOINT_SCHEMA) {
    throw new Error('Staging manifest requires a genesis-active checkpoint');
  }
  requireBytes32(value.checkpoint.manifestHash, 'checkpoint.manifestHash');
  requireAddress(value.checkpoint.signer, 'checkpoint.signer');

  const componentEntries = Object.entries(value.components);
  if (componentEntries.length !== 5) throw new Error('Staging manifest component set is incomplete');
  for (const [name, component] of componentEntries) {
    if (!/^[0-9a-f]{40}$/.test(component.revision)) throw new Error(`${name} revision must be a full lowercase Git commit`);
    requireSha256(component.artifactSha256, `${name}.artifactSha256`);
  }
  if (value.components.helios.revision !== PINNED_HELIOS_COMMIT) throw new Error('Staging manifest Helios commit mismatch');
  if (value.components.helios.artifactSha256 !== PINNED_HELIOS_BINARY_SHA256) {
    throw new Error('Staging manifest Helios binary hash mismatch');
  }

  const contractEntries = Object.entries(value.contracts);
  if (contractEntries.length === 0) throw new Error('Staging manifest must list deployed contracts');
  for (const [name, address] of contractEntries) {
    requireSafeLabel(name, `contracts.${name}`);
    if (!name.startsWith('l1') && !name.startsWith('l2')) {
      throw new Error(`Staging contract ${name} does not identify its chain`);
    }
    requireAddress(address, `contracts.${name}`);
  }
  for (const name of REQUIRED_STAGING_CONTRACTS) {
    if (!Object.prototype.hasOwnProperty.call(value.contracts, name)) {
      throw new Error(`Staging manifest is missing required contract ${name}`);
    }
  }
  const codeHashEntries = Object.entries(value.contractCodeHashes || {});
  if (codeHashEntries.length !== contractEntries.length) {
    throw new Error('Staging contract code-hash set does not match the address set');
  }
  for (const [name, codeHash] of codeHashEntries) {
    if (!Object.prototype.hasOwnProperty.call(value.contracts, name)) {
      throw new Error(`Staging code hash has no contract address: ${name}`);
    }
    requireBytes32(codeHash, `contractCodeHashes.${name}`);
  }
  for (const [name] of contractEntries) {
    if (!Object.prototype.hasOwnProperty.call(value.contractCodeHashes, name)) {
      throw new Error(`Staging contract ${name} is missing its runtime code hash`);
    }
  }
  requireUniqueChainContractAddresses(value.contracts, 'l1');
  requireUniqueChainContractAddresses(value.contracts, 'l2');

  const roleEntries = Object.entries(value.roles);
  const roleAddresses = roleEntries.map(([name, address]) => {
    requireAddress(address, `roles.${name}`);
    return address.toLowerCase();
  });
  if (new Set(roleAddresses).size !== roleAddresses.length) {
    throw new Error('Staging operational and governance roles must use separate addresses');
  }
  if (roleAddresses.includes('0x905179aa177fd8727ce67479fb562f2472704b31')) {
    throw new Error('Retired testnet-1 admin is forbidden in staging roles');
  }
  const frozenOperationalRoles: Array<[keyof typeof STAGING_OPERATIONAL_ADDRESSES, string]> = [
    ['deployer', value.roles.deployer],
    ['sequencer', value.roles.sequencer],
    ['blobSubmitter', value.roles.blobSubmitter],
    ['withdrawalQueueRelayer', value.roles.withdrawalQueueRelayer],
    ['withdrawalFinalizer', value.roles.withdrawalFinalizer],
    ['feeOracleUpdater', value.roles.feeOracleUpdater],
    ['watcher', value.roles.watcher],
  ];
  for (const [role, address] of frozenOperationalRoles) {
    if (ethers.getAddress(address) !== ethers.getAddress(STAGING_OPERATIONAL_ADDRESSES[role])) {
      throw new Error(`Staging operational role ${role} does not match the frozen identity`);
    }
  }

  if (!Array.isArray(value.artifacts) || value.artifacts.length < 2) {
    throw new Error('Staging manifest must include genesis and checkpoint artifacts');
  }
  const artifactNames = new Set<string>();
  for (const artifact of value.artifacts) {
    requireSafeLabel(artifact.name, 'artifacts.name');
    if (artifactNames.has(artifact.name)) throw new Error(`Duplicate staging artifact ${artifact.name}`);
    artifactNames.add(artifact.name);
    if (!isSafeRelativePath(artifact.path)) throw new Error(`Unsafe staging artifact path ${artifact.path}`);
    requireSha256(artifact.sha256, `artifacts.${artifact.name}.sha256`);
    if (artifact.required !== true) throw new Error('Manifest artifacts must be release-required');
  }
  if (!artifactNames.has('genesis') || !artifactNames.has('checkpoint')) {
    throw new Error('Staging manifest must name genesis and checkpoint artifacts');
  }
  if (!Number.isFinite(Date.parse(value.createdAt))) throw new Error('Invalid staging manifest creation timestamp');
  requireAddress(value.signer, 'signer');
}

function validateReplayRegistry(value: StagingDeploymentManifestUnsigned['network']['replayRegistry']): void {
  if (value.address.toLowerCase() !== TEQOIN_REPLAY_REGISTRY_ADDRESS.toLowerCase()) {
    throw new Error('Staging replay registry address mismatch');
  }
  if (value.nonce !== '1' || value.balance !== '0') throw new Error('Staging replay registry allocation mismatch');
  if (value.codeHash.toLowerCase() !== EMPTY_CODE_HASH || value.storageRoot.toLowerCase() !== EMPTY_TRIE_ROOT) {
    throw new Error('Staging replay registry must have empty code and storage');
  }
}

function requireUniqueChainContractAddresses(contracts: Record<string, string>, chainPrefix: 'l1' | 'l2'): void {
  const addresses = Object.entries(contracts)
    .filter(([name]) => name.startsWith(chainPrefix))
    .map(([, address]) => ethers.getAddress(address).toLowerCase());
  if (new Set(addresses).size !== addresses.length) {
    throw new Error(`Staging ${chainPrefix.toUpperCase()} contracts must use distinct addresses`);
  }
}

function requireSafeLabel(value: string, field: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) throw new Error(`${field} is not a safe label`);
}

function requireAddress(value: string, field: string): void {
  if (!ethers.isAddress(value) || value === ethers.ZeroAddress) throw new Error(`${field} must be a non-zero address`);
}

function requireBytes32(value: string, field: string): void {
  if (!ethers.isHexString(value, 32) || value === ethers.ZeroHash) throw new Error(`${field} must be non-zero bytes32`);
}

function requireSha256(value: string, field: string): void {
  if (!/^[0-9a-f]{64}$/.test(value) || /^0+$/.test(value)) throw new Error(`${field} must be lowercase SHA-256`);
}

function canonicalPositiveUint(value: string, field: string): bigint {
  if (!/^[1-9][0-9]*$/.test(value)) throw new Error(`${field} must be canonical positive decimal`);
  return BigInt(value);
}

function isSafeRelativePath(value: string): boolean {
  return value.length > 0
    && value.length <= 240
    && !value.startsWith('/')
    && !value.includes('\\')
    && value.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}
