import { ethers } from 'ethers';
import {
  GenesisActiveCheckpoint,
  isGenesisActiveCheckpoint,
  verifyCheckpoint,
} from './testnet-hardfork-checkpoint';
import {
  APPROVED_COMMITMENTS_SHA256,
  APPROVED_LIMITS_REVIEW_SHA256,
  StagingDeploymentManifestUnsigned,
  StagingComponentIdentity,
  assertStagingReleaseSignerPolicy,
  validateStagingManifestUnsigned,
} from './staging-deployment-manifest';
import {
  STAGING_L1_CHAIN_ID,
  STAGING_L2_CHAIN_ID,
  STAGING_NETWORK_ID,
  STAGING_NETWORK_NAME,
  STAGING_OPERATIONAL_ADDRESSES,
} from './staging-network';
import {
  STAGING_L2_DEPLOYER_START_NONCE,
  predictStagingL2SystemAddresses,
} from './staging-genesis';

export interface StagingL1PhaseAManifest {
  schema: 'teqoin.stagingL1Deployment.v1';
  status: 'phase-a-governance-handover-required';
  l1ChainId: string | number;
  l2ChainId: string | number;
  deployer: string;
  ownerSafe: string;
  guardianSafe: string;
  proposer: string;
  diamondCutFacet: string;
  diamondCutFacetCodeHash: string;
  diamondLoupeFacet: string;
  diamondLoupeFacetCodeHash: string;
  ownershipFacet: string;
  ownershipFacetCodeHash: string;
  pauseFacet: string;
  pauseFacetCodeHash: string;
  forcedInclusionFacet: string;
  forcedInclusionFacetCodeHash: string;
  sequencerFacet: string;
  sequencerFacetCodeHash: string;
  bridgeFacet: string;
  bridgeFacetCodeHash: string;
  diamondInit: string;
  diamondInitCodeHash: string;
  systemConfig: string;
  systemConfigCodeHash: string;
  timelock: string;
  timelockCodeHash: string;
  upgradeRegistry: string;
  upgradeRegistryCodeHash: string;
  l1FeeVault: string;
  l1FeeVaultCodeHash: string;
  l1Escrow: string;
  l1EscrowCodeHash: string;
  l1ERC20Escrow: string;
  l1ERC20EscrowCodeHash: string;
  tokenPairRegistry: string;
  tokenPairRegistryCodeHash: string;
  diamond: string;
  diamondCodeHash: string;
  cannonDisputeGameFactory: string;
  cannonDisputeGameFactoryCodeHash: string;
  cannonGameType: string | number;
  disputeCoordinator: string;
  disputeCoordinatorCodeHash: string;
  l2Bridge: string;
  l2TokenFactory: string;
  l2MessagePasser: string;
  epochId: string;
  genesisFileSha256: string;
}

interface L2DeploymentRecord {
  address: string;
  transactionHash: string;
  blockNumber: string;
  runtimeCodeHash: string;
}

export interface StagingL2BootstrapManifest {
  schema: 'teqoin.stagingL2BootstrapDeployment.v1';
  status: 'bootstrap-state-export-required';
  chainId: string;
  l1ChainId: string;
  l1Diamond: string;
  deployer: string;
  deployerStartNonce: string;
  deployerFinalNonce: string;
  contracts: {
    l2TokenFactory: L2DeploymentRecord;
    l2MessagePasser: L2DeploymentRecord;
    l2Bridge: L2DeploymentRecord;
    l1GasPriceOracle: L2DeploymentRecord;
  };
  createdAt: string;
}

export interface StagingManifestAssemblyInput {
  releaseId: string;
  createdAt: string;
  genesisFileSha256: string;
  checkpoint: GenesisActiveCheckpoint;
  l1: StagingL1PhaseAManifest;
  l2: StagingL2BootstrapManifest;
  components: {
    sequencer: StagingComponentIdentity;
    teqoinCore: StagingComponentIdentity;
    teqoinGeth: StagingComponentIdentity;
    contracts: StagingComponentIdentity;
    helios: StagingComponentIdentity;
  };
  artifacts: StagingDeploymentManifestUnsigned['artifacts'];
}

export interface StagingDocumentAuthorities {
  checkpointSigner: string;
  manifestSigner: string;
}

const L1_CREATE_FIELDS = [
  'diamondCutFacet',
  'diamondLoupeFacet',
  'ownershipFacet',
  'pauseFacet',
  'forcedInclusionFacet',
  'sequencerFacet',
  'bridgeFacet',
  'diamondInit',
  'systemConfig',
  'timelock',
  'upgradeRegistry',
  'l1FeeVault',
  'l1Escrow',
  'l1ERC20Escrow',
  'tokenPairRegistry',
  'diamond',
] as const;

export function assembleUnsignedStagingManifest(
  input: StagingManifestAssemblyInput,
): StagingDeploymentManifestUnsigned {
  const manifest = assembleUnsignedStagingManifestForAuthorities(input, {
    checkpointSigner: STAGING_OPERATIONAL_ADDRESSES.checkpointSigner,
    manifestSigner: STAGING_OPERATIONAL_ADDRESSES.manifestSigner,
  });
  assertStagingReleaseSignerPolicy(manifest);
  return manifest;
}

/** Allows deterministic ephemeral authorities in offline unit tests. */
export function assembleUnsignedStagingManifestForAuthorities(
  input: StagingManifestAssemblyInput,
  authorities: StagingDocumentAuthorities,
): StagingDeploymentManifestUnsigned {
  verifyCheckpoint(input.checkpoint, input.checkpoint.manifestHash);
  if (!isGenesisActiveCheckpoint(input.checkpoint)) {
    throw new Error('Staging release requires a genesis-active checkpoint');
  }
  requireSameAddress(
    input.checkpoint.signer,
    authorities.checkpointSigner,
    'checkpoint signer',
  );
  validateSha256(input.genesisFileSha256, 'genesis file');
  if (input.checkpoint.genesisEpoch.genesisFileSha256.slice(2).toLowerCase() !== input.genesisFileSha256) {
    throw new Error('Checkpoint does not bind the supplied genesis file');
  }

  validateL1Manifest(input.l1, input.genesisFileSha256);
  validateL2Manifest(input.l2, input.l1);
  if (input.l1.epochId !== input.checkpoint.epochId) {
    throw new Error('Staging L1 deployment epoch does not match the checkpoint');
  }
  requireSameAddress(input.checkpoint.postFork.settlementContract, input.l1.diamond, 'checkpoint settlement');
  requireSameAddress(input.checkpoint.postFork.systemConfig, input.l1.systemConfig, 'checkpoint SystemConfig');
  requireSameAddress(input.checkpoint.postFork.l2Bridge, input.l2.contracts.l2Bridge.address, 'checkpoint L2 bridge');
  requireSameAddress(
    input.checkpoint.postFork.l2MessagePasser,
    input.l2.contracts.l2MessagePasser.address,
    'checkpoint message passer',
  );

  const manifest: StagingDeploymentManifestUnsigned = {
    schema: 'teqoin.stagingDeploymentManifest.v1',
    releaseId: input.releaseId,
    network: {
      name: STAGING_NETWORK_NAME,
      l1ChainId: STAGING_L1_CHAIN_ID.toString(),
      l2ChainId: STAGING_L2_CHAIN_ID.toString(),
      networkId: STAGING_NETWORK_ID.toString(),
      activationMode: 'genesis-active',
      activationL2Block: '0',
      firstRuleL2Block: '1',
      genesisBlockHash: input.checkpoint.genesisEpoch.blockHash,
      genesisStateRoot: input.checkpoint.genesisEpoch.stateRoot,
      genesisFileSha256: input.genesisFileSha256,
      replayRegistry: { ...input.checkpoint.replayProtection },
    },
    specifications: {
      commitmentsSha256: APPROVED_COMMITMENTS_SHA256,
      limitsReviewSha256: APPROVED_LIMITS_REVIEW_SHA256,
    },
    checkpoint: {
      schema: input.checkpoint.schema,
      manifestHash: input.checkpoint.manifestHash,
      signer: input.checkpoint.signer,
    },
    components: input.components,
    contracts: {
      l1DiamondCutFacet: input.l1.diamondCutFacet,
      l1DiamondLoupeFacet: input.l1.diamondLoupeFacet,
      l1OwnershipFacet: input.l1.ownershipFacet,
      l1PauseFacet: input.l1.pauseFacet,
      l1ForcedInclusionFacet: input.l1.forcedInclusionFacet,
      l1SequencerFacet: input.l1.sequencerFacet,
      l1BridgeFacet: input.l1.bridgeFacet,
      l1DiamondInit: input.l1.diamondInit,
      l1SystemConfig: input.l1.systemConfig,
      l1Timelock: input.l1.timelock,
      l1UpgradeRegistry: input.l1.upgradeRegistry,
      l1FeeVault: input.l1.l1FeeVault,
      l1EthEscrow: input.l1.l1Escrow,
      l1Erc20Escrow: input.l1.l1ERC20Escrow,
      l1TokenPairRegistry: input.l1.tokenPairRegistry,
      l1Diamond: input.l1.diamond,
      l1CannonDisputeGameFactory: input.l1.cannonDisputeGameFactory,
      l1DisputeCoordinator: input.l1.disputeCoordinator,
      l2TokenFactory: input.l2.contracts.l2TokenFactory.address,
      l2MessagePasser: input.l2.contracts.l2MessagePasser.address,
      l2Bridge: input.l2.contracts.l2Bridge.address,
      l2L1GasPriceOracle: input.l2.contracts.l1GasPriceOracle.address,
    },
    contractCodeHashes: {
      l1DiamondCutFacet: input.l1.diamondCutFacetCodeHash,
      l1DiamondLoupeFacet: input.l1.diamondLoupeFacetCodeHash,
      l1OwnershipFacet: input.l1.ownershipFacetCodeHash,
      l1PauseFacet: input.l1.pauseFacetCodeHash,
      l1ForcedInclusionFacet: input.l1.forcedInclusionFacetCodeHash,
      l1SequencerFacet: input.l1.sequencerFacetCodeHash,
      l1BridgeFacet: input.l1.bridgeFacetCodeHash,
      l1DiamondInit: input.l1.diamondInitCodeHash,
      l1SystemConfig: input.l1.systemConfigCodeHash,
      l1Timelock: input.l1.timelockCodeHash,
      l1UpgradeRegistry: input.l1.upgradeRegistryCodeHash,
      l1FeeVault: input.l1.l1FeeVaultCodeHash,
      l1EthEscrow: input.l1.l1EscrowCodeHash,
      l1Erc20Escrow: input.l1.l1ERC20EscrowCodeHash,
      l1TokenPairRegistry: input.l1.tokenPairRegistryCodeHash,
      l1Diamond: input.l1.diamondCodeHash,
      l1CannonDisputeGameFactory: input.l1.cannonDisputeGameFactoryCodeHash,
      l1DisputeCoordinator: input.l1.disputeCoordinatorCodeHash,
      l2TokenFactory: input.l2.contracts.l2TokenFactory.runtimeCodeHash,
      l2MessagePasser: input.l2.contracts.l2MessagePasser.runtimeCodeHash,
      l2Bridge: input.l2.contracts.l2Bridge.runtimeCodeHash,
      l2L1GasPriceOracle: input.l2.contracts.l1GasPriceOracle.runtimeCodeHash,
    },
    roles: {
      deployer: input.l1.deployer,
      ownerSafe: input.l1.ownerSafe,
      guardianSafe: input.l1.guardianSafe,
      sequencer: STAGING_OPERATIONAL_ADDRESSES.sequencer,
      blobSubmitter: STAGING_OPERATIONAL_ADDRESSES.blobSubmitter,
      withdrawalQueueRelayer: STAGING_OPERATIONAL_ADDRESSES.withdrawalQueueRelayer,
      withdrawalFinalizer: STAGING_OPERATIONAL_ADDRESSES.withdrawalFinalizer,
      feeOracleUpdater: STAGING_OPERATIONAL_ADDRESSES.feeOracleUpdater,
      watcher: STAGING_OPERATIONAL_ADDRESSES.watcher,
    },
    artifacts: input.artifacts,
    createdAt: input.createdAt,
    signer: authorities.manifestSigner,
  };

  validateStagingManifestUnsigned(manifest);
  return manifest;
}

function validateL1Manifest(value: StagingL1PhaseAManifest, genesisFileSha256: string): void {
  if (value.schema !== 'teqoin.stagingL1Deployment.v1') throw new Error('Unsupported staging L1 deployment schema');
  if (value.status !== 'phase-a-governance-handover-required') throw new Error('Staging L1 deployment is not phase A');
  if (BigInt(value.l1ChainId) !== STAGING_L1_CHAIN_ID || BigInt(value.l2ChainId) !== STAGING_L2_CHAIN_ID) {
    throw new Error('Staging L1 deployment chain identity mismatch');
  }
  requireSameAddress(value.deployer, STAGING_OPERATIONAL_ADDRESSES.deployer, 'L1 deployer');
  requireSameAddress(value.proposer, STAGING_OPERATIONAL_ADDRESSES.sequencer, 'L1 proposer');
  if (value.genesisFileSha256.toLowerCase() !== `0x${genesisFileSha256}`) {
    throw new Error('Staging L1 deployment is not bound to the genesis file');
  }
  const gameType = BigInt(value.cannonGameType);
  if (gameType < 0n || gameType > 0xffff_ffffn) {
    throw new Error('Staging Cannon game type exceeds uint32');
  }
  for (let nonce = 0; nonce < L1_CREATE_FIELDS.length; nonce += 1) {
    const field = L1_CREATE_FIELDS[nonce];
    requireSameAddress(
      value[field],
      ethers.getCreateAddress({ from: value.deployer, nonce }),
      `L1 deterministic deployment ${field}`,
    );
  }
}

function validateL2Manifest(value: StagingL2BootstrapManifest, l1: StagingL1PhaseAManifest): void {
  if (value.schema !== 'teqoin.stagingL2BootstrapDeployment.v1') {
    throw new Error('Unsupported staging L2 bootstrap schema');
  }
  if (value.status !== 'bootstrap-state-export-required') throw new Error('Staging L2 bootstrap status mismatch');
  if (BigInt(value.l1ChainId) !== STAGING_L1_CHAIN_ID || BigInt(value.chainId) !== STAGING_L2_CHAIN_ID) {
    throw new Error('Staging L2 bootstrap chain identity mismatch');
  }
  if (
    value.deployerStartNonce !== STAGING_L2_DEPLOYER_START_NONCE.toString()
    || value.deployerFinalNonce !== '4'
  ) throw new Error('Staging L2 bootstrap nonce range mismatch');
  requireSameAddress(value.deployer, STAGING_OPERATIONAL_ADDRESSES.deployer, 'L2 deployer');
  requireSameAddress(value.l1Diamond, l1.diamond, 'L2 bootstrap L1 diamond');

  const predicted = predictStagingL2SystemAddresses(value.deployer, STAGING_L2_DEPLOYER_START_NONCE);
  for (const [field, expected] of Object.entries(predicted)) {
    const recordField = field as keyof StagingL2BootstrapManifest['contracts'];
    validateL2DeploymentRecord(value.contracts[recordField], expected, field);
  }
  requireSameAddress(l1.l2TokenFactory, value.contracts.l2TokenFactory.address, 'L1-recorded L2 token factory');
  requireSameAddress(l1.l2MessagePasser, value.contracts.l2MessagePasser.address, 'L1-recorded L2 message passer');
  requireSameAddress(l1.l2Bridge, value.contracts.l2Bridge.address, 'L1-recorded L2 bridge');
}

function validateL2DeploymentRecord(record: L2DeploymentRecord | undefined, expected: string, field: string): void {
  if (!record) throw new Error(`Missing staging L2 deployment record ${field}`);
  requireSameAddress(record.address, expected, `L2 deterministic deployment ${field}`);
  requireNonzeroBytes32(record.transactionHash, `${field}.transactionHash`);
  requireNonzeroBytes32(record.runtimeCodeHash, `${field}.runtimeCodeHash`);
  if (!/^[1-9][0-9]*$/.test(record.blockNumber)) throw new Error(`${field}.blockNumber must be positive decimal`);
}

function validateSha256(value: string, field: string): void {
  if (!/^[0-9a-f]{64}$/.test(value) || /^0+$/.test(value)) {
    throw new Error(`${field} SHA-256 must be lowercase and non-zero`);
  }
}

function requireNonzeroBytes32(value: string, field: string): void {
  if (!ethers.isHexString(value, 32) || value === ethers.ZeroHash) {
    throw new Error(`${field} must be non-zero bytes32`);
  }
}

function requireSameAddress(actual: string, expected: string, field: string): void {
  if (!ethers.isAddress(actual) || ethers.getAddress(actual) !== ethers.getAddress(expected)) {
    throw new Error(`${field} mismatch expected=${expected} actual=${actual}`);
  }
}
