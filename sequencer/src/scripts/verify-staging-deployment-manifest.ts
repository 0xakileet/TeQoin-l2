import * as dotenv from 'dotenv';
import { ethers } from 'ethers';
import {
  GenesisActiveCheckpoint,
  isGenesisActiveCheckpoint,
  loadAndVerifyCheckpoint,
} from '../services/testnet-hardfork-checkpoint';
import {
  assertStagingCheckpointBinding,
  assertStagingContractCodePolicy,
  assertStagingReleaseSignerPolicy,
  assertStagingRoleCodePolicy,
  loadAndVerifyStagingManifest,
} from '../services/staging-deployment-manifest';

dotenv.config();

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

async function main(): Promise<void> {
  const manifestPath = required('STAGING_DEPLOYMENT_MANIFEST_PATH');
  const manifestPin = required('STAGING_DEPLOYMENT_MANIFEST_HASH');
  const checkpointPath = required('TESTNET_HARDFORK_CHECKPOINT_PATH');
  const manifest = loadAndVerifyStagingManifest(manifestPath, manifestPin);
  assertStagingReleaseSignerPolicy(manifest);
  const checkpoint = loadAndVerifyCheckpoint(checkpointPath, manifest.checkpoint.manifestHash);
  if (!isGenesisActiveCheckpoint(checkpoint)) {
    throw new Error('Staging release requires a genesis-active checkpoint');
  }
  assertStagingCheckpointBinding(manifest, checkpoint as GenesisActiveCheckpoint);

  const provider = new ethers.JsonRpcProvider(required('L1_RPC_URL'), undefined, { staticNetwork: true });
  const l2Provider = new ethers.JsonRpcProvider(required('L2_RPC_URL'), undefined, { staticNetwork: true });
  try {
    const [network, l2Network] = await Promise.all([provider.getNetwork(), l2Provider.getNetwork()]);
    if (network.chainId !== BigInt(manifest.network.l1ChainId)) {
      throw new Error('Staging manifest L1 chain does not match verification RPC');
    }
    if (l2Network.chainId !== BigInt(manifest.network.l2ChainId)) {
      throw new Error('Staging manifest L2 chain does not match verification RPC');
    }
    const genesis = await l2Provider.send('eth_getBlockByNumber', ['0x0', false]) as {
      hash?: string;
      stateRoot?: string;
    } | null;
    if (
      !genesis
      || genesis.hash?.toLowerCase() !== manifest.network.genesisBlockHash.toLowerCase()
      || genesis.stateRoot?.toLowerCase() !== manifest.network.genesisStateRoot.toLowerCase()
    ) throw new Error('Staging L2 RPC genesis does not match the signed manifest');

    const replay = manifest.network.replayRegistry;
    const [replayNonce, replayBalance, replayCode, replayProof] = await Promise.all([
      l2Provider.send('eth_getTransactionCount', [replay.address, '0x0']),
      l2Provider.send('eth_getBalance', [replay.address, '0x0']),
      l2Provider.send('eth_getCode', [replay.address, '0x0']),
      l2Provider.send('eth_getProof', [replay.address, [], '0x0']),
    ]) as [string, string, string, { codeHash?: string; storageHash?: string }];
    if (
      BigInt(replayNonce) !== 1n
      || BigInt(replayBalance) !== 0n
      || replayCode !== '0x'
      || replayProof.codeHash?.toLowerCase() !== replay.codeHash.toLowerCase()
      || replayProof.storageHash?.toLowerCase() !== replay.storageRoot.toLowerCase()
    ) throw new Error('Staging replay-registry genesis allocation mismatch');

    await assertStagingRoleCodePolicy(manifest, provider);
    await assertStagingContractCodePolicy(manifest, provider, l2Provider);
  } finally {
    await Promise.all([provider.destroy(), l2Provider.destroy()]);
  }

  console.log(JSON.stringify({
    ok: true,
    releaseId: manifest.releaseId,
    manifestHash: manifest.manifestHash,
    checkpointHash: checkpoint.manifestHash,
    l1ChainId: manifest.network.l1ChainId,
    l2ChainId: manifest.network.l2ChainId,
    genesisBlockHash: manifest.network.genesisBlockHash,
    firstRuleL2Block: manifest.network.firstRuleL2Block,
    rolesVerified: Object.keys(manifest.roles).length,
  }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
