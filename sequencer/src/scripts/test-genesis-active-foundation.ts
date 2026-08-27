import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ethers } from 'ethers';
import {
  EMPTY_CODE_HASH,
  EMPTY_TRIE_ROOT,
  GenesisActiveCheckpoint,
  GenesisActiveCheckpointUnsigned,
  TEQOIN_REPLAY_REGISTRY_ADDRESS,
  TESTNET_GENESIS_CHECKPOINT_SCHEMA,
  checkpointFirstRuleL2Block,
  checkpointL2Anchor,
  signCheckpoint,
  signCheckpointWithSigner,
  verifyCheckpoint,
} from '../services/testnet-hardfork-checkpoint';
import {
  activationParentL2Block,
  firstRuleL2Block,
  isGenesisActive,
} from '../services/testnet-hardfork-activation';
import { isOriginBatchStart } from '../services/l1-origin-derivation.service';
import {
  APPROVED_COMMITMENTS_SHA256,
  APPROVED_LIMITS_REVIEW_SHA256,
  PINNED_HELIOS_BINARY_SHA256,
  PINNED_HELIOS_COMMIT,
  STAGING_DEPLOYMENT_MANIFEST_SCHEMA,
  StagingDeploymentManifestUnsigned,
  assertStagingCheckpointBinding,
  assertStagingContractCodePolicy,
  assertStagingReleaseSignerPolicy,
  assertStagingRoleCodePolicy,
  signStagingManifest,
  signStagingManifestWithSigner,
  validateStagingManifestUnsigned,
  verifyStagingManifest,
} from '../services/staging-deployment-manifest';
import {
  StagingL1PhaseAManifest,
  StagingL2BootstrapManifest,
  StagingManifestAssemblyInput,
  assembleUnsignedStagingManifest,
  assembleUnsignedStagingManifestForAuthorities,
} from '../services/staging-manifest-assembler';
import {
  loadEncryptedSigningWallet,
  secureExternalSecretFile,
} from '../services/secure-signing-wallet';
import {
  STAGING_L2_CHAIN_ID,
  STAGING_NETWORK_NAME,
  STAGING_OPERATIONAL_ADDRESSES,
  stagingNetworkIdentity,
  validateStagingNetworkIdentity,
} from '../services/staging-network';
import { predictStagingL2SystemAddresses } from '../services/staging-genesis';

let scenarios = 0;

function scenario(name: string, fn: () => void): void {
  fn();
  scenarios += 1;
  process.stdout.write(`ok - ${name}\n`);
}

async function asyncScenario(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  scenarios += 1;
  process.stdout.write(`ok - ${name}\n`);
}

function rejects(name: string, fn: () => void, pattern: RegExp): void {
  assert.throws(fn, pattern, name);
  scenarios += 1;
  process.stdout.write(`ok - ${name}\n`);
}

async function main(): Promise<void> {
  scenario('private testnet-2 identity is frozen and internally consistent', () => {
    const identity = stagingNetworkIdentity();
    validateStagingNetworkIdentity(identity);
    assert.equal(identity.l2ChainId, '420378');
    assert.equal(identity.networkId, identity.l2ChainId);
    assert.equal(identity.name, STAGING_NETWORK_NAME);
  });
  rejects('staging identity rejects chain ID drift', () => validateStagingNetworkIdentity({
    ...stagingNetworkIdentity(),
    l2ChainId: '900002',
  }), /l2ChainId/);
  scenario('activation zero maps to rule-active block one', () => {
    assert.equal(firstRuleL2Block(0n), 1n);
    assert.equal(activationParentL2Block(0n), 0n);
    assert.equal(isGenesisActive(0n), true);
  });
  scenario('nonzero activation preserves transition semantics', () => {
    assert.equal(firstRuleL2Block(1000n), 1000n);
    assert.equal(activationParentL2Block(1000n), 999n);
    assert.equal(isGenesisActive(1000n), false);
  });
  scenario('batch start accepts block one under genesis activation', () => {
    assert.equal(isOriginBatchStart(0n, 0n, 100n), false);
    assert.equal(isOriginBatchStart(1n, 0n, 100n), true);
    assert.equal(isOriginBatchStart(101n, 0n, 100n), true);
    assert.equal(isOriginBatchStart(100n, 0n, 100n), false);
  });
  rejects('negative activation is rejected', () => firstRuleL2Block(-1n), /cannot be negative/);

  const checkpointKey = ethers.Wallet.createRandom().privateKey;
  const checkpointSigner = new ethers.Wallet(checkpointKey).address.toLowerCase();
  const unsigned = genesisCheckpoint(checkpointSigner);
  const checkpoint = await signCheckpoint(unsigned, checkpointKey);
  await asyncScenario('checkpoint supports an encrypted-wallet signer interface', async () => {
    const signed = await signCheckpointWithSigner(unsigned, new ethers.Wallet(checkpointKey));
    verifyCheckpoint(signed, signed.manifestHash);
  });

  scenario('signed genesis checkpoint verifies and anchors block zero', () => {
    verifyCheckpoint(checkpoint, checkpoint.manifestHash);
    const anchor = checkpointL2Anchor(checkpoint);
    assert.equal(anchor.mode, 'genesis-active');
    assert.equal(anchor.blockNumber, 0n);
    assert.equal(anchor.l2ChainId, STAGING_L2_CHAIN_ID);
    assert.equal(checkpointFirstRuleL2Block(checkpoint), 1n);
  });
  rejects('genesis checkpoint rejects a legacy epoch', () => verifyCheckpoint({
    ...checkpoint,
    legacyEpoch: { terminalBlock: '0' },
  } as any), /cannot contain a legacy epoch/);
  rejects('genesis checkpoint rejects a first-rule gap', () => verifyCheckpoint({
    ...checkpoint,
    postFork: { ...checkpoint.postFork, firstRuleL2Block: '2' },
  } as any), /activation 0 and first-rule block 1/);
  rejects('genesis checkpoint rejects a nonzero parent', () => verifyCheckpoint({
    ...checkpoint,
    genesisEpoch: { ...checkpoint.genesisEpoch, parentHash: hash('not-zero') },
  }), /parent hash must be zero/);
  rejects('genesis checkpoint rejects an unreserved replay account', () => verifyCheckpoint({
    ...checkpoint,
    replayProtection: { ...checkpoint.replayProtection, nonce: '0' },
  } as any), /nonce 1 and zero balance/);
  rejects('genesis checkpoint rejects replay code', () => verifyCheckpoint({
    ...checkpoint,
    replayProtection: { ...checkpoint.replayProtection, codeHash: hash('code') },
  }), /empty code and storage/);
  rejects('genesis checkpoint rejects an inherited deposit cursor', () => verifyCheckpoint({
    ...checkpoint,
    l1Origin: {
      ...checkpoint.l1Origin,
      previousDepositSource: {
        blockNumber: '6999',
        transactionIndex: '0',
        logIndex: '0',
        blockHash: hash('cursor-block'),
        transactionHash: hash('cursor-tx'),
      },
    },
  }), /cannot inherit a deposit cursor/);
  rejects('genesis checkpoint rejects a mismatched genesis-file proof binding', () => verifyCheckpoint({
    ...checkpoint,
    proofBinding: { ...checkpoint.proofBinding, genesisFileSha256: hash('other-file') },
  }), /not bound to the genesis file/);
  rejects('genesis checkpoint rejects content tampering under the old signature', () => verifyCheckpoint({
    ...checkpoint,
    genesisEpoch: { ...checkpoint.genesisEpoch, gasLimit: '31000000' },
  }), /manifest hash mismatch/);

  const manifestKey = ethers.Wallet.createRandom().privateKey;
  const manifestSigner = new ethers.Wallet(manifestKey).address.toLowerCase();
  const manifestUnsigned = stagingManifest(manifestSigner, checkpoint.manifestHash, checkpointSigner);
  const manifest = await signStagingManifest(manifestUnsigned, manifestKey);
  await asyncScenario('manifest supports an encrypted-wallet signer interface', async () => {
    const signed = await signStagingManifestWithSigner(manifestUnsigned, new ethers.Wallet(manifestKey));
    verifyStagingManifest(signed, signed.manifestHash);
  });
  await asyncScenario('signed staging manifest verifies', async () => {
    verifyStagingManifest(manifest, manifest.manifestHash);
  });
  scenario('staging manifest cross-binds the signed genesis checkpoint', () => {
    assertStagingCheckpointBinding(manifest, checkpoint);
  });
  const assemblyInput = stagingAssemblyFixture(checkpoint, manifestUnsigned);
  scenario('unsigned manifest assembler cross-checks L1, L2, genesis, and checkpoint records', () => {
    const assembled = assembleUnsignedStagingManifestForAuthorities(assemblyInput, {
      checkpointSigner,
      manifestSigner,
    });
    assert.equal(Object.keys(assembled.contracts).length, 22);
    assert.equal(assembled.network.genesisFileSha256, checkpoint.genesisEpoch.genesisFileSha256.slice(2));
    assert.equal(assembled.checkpoint.manifestHash, checkpoint.manifestHash);
  });
  rejects('production manifest assembly rejects an unapproved checkpoint authority', () => {
    assembleUnsignedStagingManifest(assemblyInput);
  }, /checkpoint signer mismatch/);
  rejects('manifest assembly rejects deterministic L2 address drift', () => {
    assembleUnsignedStagingManifestForAuthorities({
      ...assemblyInput,
      l2: {
        ...assemblyInput.l2,
        contracts: {
          ...assemblyInput.l2.contracts,
          l2Bridge: {
            ...assemblyInput.l2.contracts.l2Bridge,
            address: address(99),
          },
        },
      },
    }, { checkpointSigner, manifestSigner });
  }, /L2 deterministic deployment l2Bridge mismatch/);
  rejects('manifest assembly rejects a different genesis file', () => {
    assembleUnsignedStagingManifestForAuthorities({
      ...assemblyInput,
      genesisFileSha256: sha('different-genesis'),
    }, { checkpointSigner, manifestSigner });
  }, /does not bind the supplied genesis file/);
  rejects('staging manifest rejects a checkpoint with a different genesis state', () => {
    const changed = {
      ...checkpoint,
      genesisEpoch: { ...checkpoint.genesisEpoch, stateRoot: hash('other-state') },
    };
    assertStagingCheckpointBinding(manifest, changed);
  }, /manifest hash mismatch/);
  await asyncScenario('staging role policy accepts contract safes and undelegated signing EOAs', async () => {
    await assertStagingRoleCodePolicy(manifestUnsigned, new MockCodeRpc(manifestUnsigned));
  });
  await asyncScenario('staging contract policy requires code on each declared chain', async () => {
    await assertStagingContractCodePolicy(
      manifestUnsigned,
      new MockContractCodeRpc(),
      new MockContractCodeRpc(),
    );
  });
  await assert.rejects(async () => {
    const l1 = new MockContractCodeRpc();
    l1.overrides.set(manifestUnsigned.contracts.l1Diamond.toLowerCase(), '0x');
    await assertStagingContractCodePolicy(manifestUnsigned, l1, new MockContractCodeRpc());
  }, /l1Diamond has no deployed code/);
  scenarios += 1;
  process.stdout.write('ok - staging contract policy rejects a codeless deployment\n');
  await assert.rejects(async () => {
    const l1 = new MockContractCodeRpc();
    l1.overrides.set(manifestUnsigned.contracts.l1Diamond.toLowerCase(), '0x6001');
    await assertStagingContractCodePolicy(manifestUnsigned, l1, new MockContractCodeRpc());
  }, /l1Diamond code hash mismatch/);
  scenarios += 1;
  process.stdout.write('ok - staging contract policy rejects runtime bytecode drift\n');
  await assert.rejects(async () => {
    const rpc = new MockCodeRpc(manifestUnsigned);
    rpc.overrides.set(
      manifestUnsigned.roles.deployer.toLowerCase(),
      `0xef0100${address(99).slice(2).toLowerCase()}`,
    );
    await assertStagingRoleCodePolicy(manifestUnsigned, rpc);
  }, /forbidden EIP-7702 delegation/);
  scenarios += 1;
  process.stdout.write('ok - staging role policy rejects EIP-7702 delegation\n');
  rejects('staging manifest rejects the legacy testnet chain ID', () => validateStagingManifestUnsigned({
    ...manifestUnsigned,
    network: { ...manifestUnsigned.network, l2ChainId: '420377', networkId: '420377' },
  }), /frozen identity/);
  rejects('staging manifest rejects an unapproved otherwise-unique chain ID', () => validateStagingManifestUnsigned({
    ...manifestUnsigned,
    network: { ...manifestUnsigned.network, l2ChainId: '900002', networkId: '900002' },
  }), /frozen identity/);
  rejects('staging manifest rejects the retired testnet-1 admin', () => validateStagingManifestUnsigned({
    ...manifestUnsigned,
    roles: { ...manifestUnsigned.roles, deployer: '0x905179aA177fD8727ce67479Fb562f2472704b31' },
  }), /Retired testnet-1 admin/);
  rejects('staging manifest requires role separation', () => validateStagingManifestUnsigned({
    ...manifestUnsigned,
    roles: { ...manifestUnsigned.roles, guardianSafe: manifestUnsigned.roles.ownerSafe },
  }), /separate addresses/);
  rejects('staging manifest requires the complete release contract set', () => {
    const contracts = { ...manifestUnsigned.contracts };
    delete contracts.l1BridgeFacet;
    validateStagingManifestUnsigned({ ...manifestUnsigned, contracts });
  }, /missing required contract l1BridgeFacet/);
  rejects('staging manifest rejects contracts without an explicit chain', () => validateStagingManifestUnsigned({
    ...manifestUnsigned,
    contracts: { ...manifestUnsigned.contracts, mysteryContract: address(90) },
  }), /does not identify its chain/);
  rejects('staging manifest requires one runtime code hash per contract', () => {
    const contractCodeHashes = { ...manifestUnsigned.contractCodeHashes };
    delete contractCodeHashes.l1BridgeFacet;
    validateStagingManifestUnsigned({ ...manifestUnsigned, contractCodeHashes });
  }, /code-hash set does not match/);
  rejects('staging manifest rejects same-chain contract address reuse', () => validateStagingManifestUnsigned({
    ...manifestUnsigned,
    contracts: {
      ...manifestUnsigned.contracts,
      l1BridgeFacet: manifestUnsigned.contracts.l1SequencerFacet,
    },
  }), /L1 contracts must use distinct addresses/);
  rejects('staging manifest pins operational role addresses', () => validateStagingManifestUnsigned({
    ...manifestUnsigned,
    roles: { ...manifestUnsigned.roles, sequencer: address(99) },
  }), /sequencer does not match the frozen identity/);
  scenario('release signer policy accepts only frozen document authorities', () => {
    assertStagingReleaseSignerPolicy({
      ...manifestUnsigned,
      signer: STAGING_OPERATIONAL_ADDRESSES.manifestSigner,
      checkpoint: {
        ...manifestUnsigned.checkpoint,
        signer: STAGING_OPERATIONAL_ADDRESSES.checkpointSigner,
      },
    });
  });
  rejects('release signer policy rejects a self-declared manifest signer', () => {
    assertStagingReleaseSignerPolicy(manifestUnsigned);
  }, /frozen release authority/);
  rejects('staging manifest pins the approved consensus specification', () => validateStagingManifestUnsigned({
    ...manifestUnsigned,
    specifications: { ...manifestUnsigned.specifications, commitmentsSha256: sha('different-spec') },
  }), /approved commitments/);
  rejects('staging manifest rejects path traversal', () => validateStagingManifestUnsigned({
    ...manifestUnsigned,
    artifacts: manifestUnsigned.artifacts.map((artifact, index) => (
      index === 0 ? { ...artifact, path: '../genesis.json' } : artifact
    )),
  }), /Unsafe staging artifact path/);
  rejects('staging manifest signature binds every release field', () => verifyStagingManifest({
    ...manifest,
    releaseId: 'private-testnet2-r2',
  }), /manifest hash mismatch/);

  await testExternalSecretFilePolicy();

  console.log(JSON.stringify({ ok: true, scenarios }, null, 2));
}

async function testExternalSecretFilePolicy(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'teqoin-staging-secret-policy-'));
  try {
    const secret = join(directory, 'secret.json');
    writeFileSync(secret, '{"crypto":{}}\n', { mode: 0o600 });
    scenario('external signer files accept owner-only regular files', () => {
      assert.equal(secureExternalSecretFile(secret, {
        label: 'Test secret',
        maxBytes: 1024,
      }), secret);
    });

    const wallet = ethers.Wallet.createRandom();
    const password = 'staging-test-password';
    const encrypted = await ethers.encryptKeystoreJson({
      address: wallet.address,
      privateKey: wallet.privateKey,
    }, password, { scrypt: { N: 1024, r: 8, p: 1 } });
    const passwordPath = join(directory, 'password');
    writeFileSync(secret, encrypted, { mode: 0o600 });
    writeFileSync(passwordPath, `${password}\n`, { mode: 0o600 });
    await asyncScenario('encrypted signer loader decrypts owner-only external files', async () => {
      const loaded = await loadEncryptedSigningWallet(secret, passwordPath);
      assert.equal(ethers.getAddress(await loaded.getAddress()), wallet.address);
    });

    const link = join(directory, 'secret-link.json');
    symlinkSync(secret, link);
    rejects('external signer files reject symbolic links', () => secureExternalSecretFile(link, {
      label: 'Test secret',
      maxBytes: 1024,
    }), /cannot be a symbolic link/);

    chmodSync(secret, 0o640);
    rejects('external signer files reject group-readable permissions', () => secureExternalSecretFile(secret, {
      label: 'Test secret',
      maxBytes: 1024,
    }), /owner-only/);

    rejects('external signer files reject repository paths', () => secureExternalSecretFile(
      resolve('package.json'),
      { label: 'Test secret', maxBytes: 1024 * 1024 },
    ), /outside the Git worktree/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

class MockCodeRpc {
  readonly overrides = new Map<string, string>();

  constructor(private readonly manifest: StagingDeploymentManifestUnsigned) {}

  async send(method: string, params: unknown[]): Promise<unknown> {
    assert.equal(method, 'eth_getCode');
    const target = String(params[0]).toLowerCase();
    const override = this.overrides.get(target);
    if (override) return override;
    if (
      target === this.manifest.roles.ownerSafe.toLowerCase()
      || target === this.manifest.roles.guardianSafe.toLowerCase()
    ) return '0x60006000';
    return '0x';
  }
}

class MockContractCodeRpc {
  readonly overrides = new Map<string, string>();

  async send(method: string, params: unknown[]): Promise<unknown> {
    assert.equal(method, 'eth_getCode');
    return this.overrides.get(String(params[0]).toLowerCase()) || '0x60006000';
  }
}

function genesisCheckpoint(signer: string): GenesisActiveCheckpointUnsigned {
  const deployer = STAGING_OPERATIONAL_ADDRESSES.deployer;
  const l2Contracts = predictStagingL2SystemAddresses(deployer, 0);
  return {
    schema: TESTNET_GENESIS_CHECKPOINT_SCHEMA,
    epochId: 'private-testnet2-v1',
    genesisEpoch: {
      label: 'private-testnet2-genesis-v1',
      l2ChainId: STAGING_L2_CHAIN_ID.toString(),
      blockNumber: '0',
      blockHash: hash('genesis-block'),
      parentHash: ethers.ZeroHash,
      stateRoot: hash('genesis-state'),
      timestamp: '1800000000',
      gasLimit: '30000000',
      baseFeePerGas: '1000000000',
      extraDataHash: hash('genesis-extra-data'),
      genesisFileSha256: hash('genesis-file'),
      chainConfigHash: hash('genesis-config'),
      allocHash: hash('genesis-alloc'),
      historyAvailability: 'canonical-from-genesis',
    },
    postFork: {
      activationL2Block: '0',
      firstRuleL2Block: '1',
      l1ChainId: '11155111',
      settlementContract: ethers.getCreateAddress({ from: deployer, nonce: 15 }),
      systemConfig: ethers.getCreateAddress({ from: deployer, nonce: 8 }),
      systemConfigVersion: '1',
      systemConfigHash: hash('system-config'),
      l2Bridge: l2Contracts.l2Bridge,
      l2MessagePasser: l2Contracts.l2MessagePasser,
      l2MessagePasserCodeHash: hash('message-passer-code'),
      l2MessagePasserStorageRoot: hash('message-passer-storage'),
      headerVersion: 5,
      codecVersion: 3,
      compressionVersion: 1,
      requiredDaModeFromBatchOne: 'blob',
    },
    replayProtection: {
      address: TEQOIN_REPLAY_REGISTRY_ADDRESS,
      nonce: '1',
      balance: '0',
      codeHash: EMPTY_CODE_HASH,
      storageRoot: EMPTY_TRIE_ROOT,
    },
    l1Origin: {
      scanStartL1Block: '7000',
      scanStartL1ParentHash: hash('l1-parent'),
      previousDepositSource: null,
      forcedQueueStart: '0',
      selectionPolicy: 'forced-reserved-then-deposit-fifo-v1',
      transactionOrder: 'deposit-then-forced-then-user-v1',
      userTransactionPolicy: 'fill-after-origin-v1',
    },
    proofBinding: {
      genesisBlockHash: hash('genesis-block'),
      genesisFileSha256: hash('genesis-file'),
      messagePasserAccountProofHash: hash('message-passer-proof'),
    },
    createdAt: '2026-08-25T00:00:00.000Z',
    signer,
  };
}

function stagingManifest(
  signer: string,
  checkpointHash: string,
  checkpointSigner: string,
): StagingDeploymentManifestUnsigned {
  const contracts = {
    l1DiamondCutFacet: address(30),
    l1DiamondLoupeFacet: address(31),
    l1OwnershipFacet: address(32),
    l1PauseFacet: address(33),
    l1ForcedInclusionFacet: address(34),
    l1SequencerFacet: address(35),
    l1BridgeFacet: address(36),
    l1DiamondInit: address(37),
    l1SystemConfig: address(38),
    l1Timelock: address(39),
    l1UpgradeRegistry: address(40),
    l1FeeVault: address(41),
    l1EthEscrow: address(42),
    l1Erc20Escrow: address(43),
    l1TokenPairRegistry: address(44),
    l1Diamond: address(45),
    l1CannonDisputeGameFactory: address(46),
    l1DisputeCoordinator: address(47),
    l2TokenFactory: address(30),
    l2MessagePasser: address(31),
    l2Bridge: address(32),
    l2L1GasPriceOracle: address(33),
  };
  const runtimeCodeHash = ethers.keccak256('0x60006000').toLowerCase();
  return {
    schema: STAGING_DEPLOYMENT_MANIFEST_SCHEMA,
    releaseId: 'private-testnet2-r1',
    network: {
      name: STAGING_NETWORK_NAME,
      l1ChainId: '11155111',
      l2ChainId: STAGING_L2_CHAIN_ID.toString(),
      networkId: STAGING_L2_CHAIN_ID.toString(),
      activationMode: 'genesis-active',
      activationL2Block: '0',
      firstRuleL2Block: '1',
      genesisBlockHash: hash('genesis-block'),
      genesisStateRoot: hash('genesis-state'),
      genesisFileSha256: hash('genesis-file').slice(2),
      replayRegistry: {
        address: TEQOIN_REPLAY_REGISTRY_ADDRESS,
        nonce: '1',
        balance: '0',
        codeHash: EMPTY_CODE_HASH,
        storageRoot: EMPTY_TRIE_ROOT,
      },
    },
    specifications: {
      commitmentsSha256: APPROVED_COMMITMENTS_SHA256,
      limitsReviewSha256: APPROVED_LIMITS_REVIEW_SHA256,
    },
    checkpoint: {
      schema: TESTNET_GENESIS_CHECKPOINT_SCHEMA,
      manifestHash: checkpointHash,
      signer: checkpointSigner,
    },
    components: {
      sequencer: { revision: '1'.repeat(40), artifactSha256: sha('sequencer') },
      teqoinCore: { revision: '2'.repeat(40), artifactSha256: sha('teqoin-core') },
      teqoinGeth: { revision: '3'.repeat(40), artifactSha256: sha('teqoin-geth') },
      contracts: { revision: '4'.repeat(40), artifactSha256: sha('contracts') },
      helios: { revision: PINNED_HELIOS_COMMIT, artifactSha256: PINNED_HELIOS_BINARY_SHA256 },
    },
    contracts,
    contractCodeHashes: Object.fromEntries(
      Object.keys(contracts).map((name) => [name, runtimeCodeHash]),
    ),
    roles: {
      deployer: STAGING_OPERATIONAL_ADDRESSES.deployer,
      ownerSafe: address(21),
      guardianSafe: address(22),
      sequencer: STAGING_OPERATIONAL_ADDRESSES.sequencer,
      blobSubmitter: STAGING_OPERATIONAL_ADDRESSES.blobSubmitter,
      withdrawalQueueRelayer: STAGING_OPERATIONAL_ADDRESSES.withdrawalQueueRelayer,
      withdrawalFinalizer: STAGING_OPERATIONAL_ADDRESSES.withdrawalFinalizer,
      feeOracleUpdater: STAGING_OPERATIONAL_ADDRESSES.feeOracleUpdater,
      watcher: STAGING_OPERATIONAL_ADDRESSES.watcher,
    },
    artifacts: [
      { name: 'genesis', path: 'network/genesis.json', sha256: sha('genesis-artifact'), required: true },
      { name: 'checkpoint', path: 'network/checkpoint.json', sha256: sha('checkpoint-artifact'), required: true },
    ],
    createdAt: '2026-08-25T00:00:00.000Z',
    signer,
  };
}

function stagingAssemblyFixture(
  checkpoint: GenesisActiveCheckpoint,
  manifest: StagingDeploymentManifestUnsigned,
): StagingManifestAssemblyInput {
  const deployer = STAGING_OPERATIONAL_ADDRESSES.deployer;
  const created = Array.from({ length: 16 }, (_, nonce) => (
    ethers.getCreateAddress({ from: deployer, nonce })
  ));
  const predictedL2 = predictStagingL2SystemAddresses(deployer, 0);
  const l1CodeHash = hash('staging-l1-runtime');
  const l1: StagingL1PhaseAManifest = {
    schema: 'teqoin.stagingL1Deployment.v1',
    status: 'phase-a-governance-handover-required',
    l1ChainId: '11155111',
    l2ChainId: STAGING_L2_CHAIN_ID.toString(),
    deployer,
    ownerSafe: manifest.roles.ownerSafe,
    guardianSafe: manifest.roles.guardianSafe,
    proposer: STAGING_OPERATIONAL_ADDRESSES.sequencer,
    diamondCutFacet: created[0],
    diamondCutFacetCodeHash: l1CodeHash,
    diamondLoupeFacet: created[1],
    diamondLoupeFacetCodeHash: l1CodeHash,
    ownershipFacet: created[2],
    ownershipFacetCodeHash: l1CodeHash,
    pauseFacet: created[3],
    pauseFacetCodeHash: l1CodeHash,
    forcedInclusionFacet: created[4],
    forcedInclusionFacetCodeHash: l1CodeHash,
    sequencerFacet: created[5],
    sequencerFacetCodeHash: l1CodeHash,
    bridgeFacet: created[6],
    bridgeFacetCodeHash: l1CodeHash,
    diamondInit: created[7],
    diamondInitCodeHash: l1CodeHash,
    systemConfig: created[8],
    systemConfigCodeHash: l1CodeHash,
    timelock: created[9],
    timelockCodeHash: l1CodeHash,
    upgradeRegistry: created[10],
    upgradeRegistryCodeHash: l1CodeHash,
    l1FeeVault: created[11],
    l1FeeVaultCodeHash: l1CodeHash,
    l1Escrow: created[12],
    l1EscrowCodeHash: l1CodeHash,
    l1ERC20Escrow: created[13],
    l1ERC20EscrowCodeHash: l1CodeHash,
    tokenPairRegistry: created[14],
    tokenPairRegistryCodeHash: l1CodeHash,
    diamond: created[15],
    diamondCodeHash: l1CodeHash,
    cannonDisputeGameFactory: address(80),
    cannonDisputeGameFactoryCodeHash: l1CodeHash,
    cannonGameType: '0',
    disputeCoordinator: address(81),
    disputeCoordinatorCodeHash: l1CodeHash,
    l2Bridge: predictedL2.l2Bridge,
    l2TokenFactory: predictedL2.l2TokenFactory,
    l2MessagePasser: predictedL2.l2MessagePasser,
    epochId: checkpoint.epochId,
    genesisFileSha256: checkpoint.genesisEpoch.genesisFileSha256,
  };
  const l2: StagingL2BootstrapManifest = {
    schema: 'teqoin.stagingL2BootstrapDeployment.v1',
    status: 'bootstrap-state-export-required',
    chainId: STAGING_L2_CHAIN_ID.toString(),
    l1ChainId: '11155111',
    l1Diamond: l1.diamond,
    deployer,
    deployerStartNonce: '0',
    deployerFinalNonce: '4',
    contracts: {
      l2TokenFactory: deploymentRecord(predictedL2.l2TokenFactory, 'token-factory', '1'),
      l2MessagePasser: deploymentRecord(predictedL2.l2MessagePasser, 'message-passer', '2'),
      l2Bridge: deploymentRecord(predictedL2.l2Bridge, 'l2-bridge', '3'),
      l1GasPriceOracle: deploymentRecord(predictedL2.l1GasPriceOracle, 'gas-oracle', '4'),
    },
    createdAt: '2026-08-25T00:00:00.000Z',
  };
  return {
    releaseId: manifest.releaseId,
    createdAt: manifest.createdAt,
    genesisFileSha256: checkpoint.genesisEpoch.genesisFileSha256.slice(2),
    checkpoint,
    l1,
    l2,
    components: manifest.components,
    artifacts: manifest.artifacts,
  };
}

function deploymentRecord(addressValue: string, label: string, blockNumber: string) {
  return {
    address: addressValue,
    transactionHash: hash(`${label}-tx`),
    blockNumber,
    runtimeCodeHash: hash(`${label}-code`),
  };
}

function hash(label: string): string {
  return ethers.keccak256(ethers.toUtf8Bytes(label)).toLowerCase();
}

function sha(label: string): string {
  return ethers.sha256(ethers.toUtf8Bytes(label)).slice(2).toLowerCase();
}

function address(value: number): string {
  return ethers.getAddress(`0x${value.toString(16).padStart(40, '0')}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
