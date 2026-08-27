import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'fs';
import { dirname, resolve } from 'path';
import * as dotenv from 'dotenv';
import { ethers } from 'ethers';
import {
  STAGING_L2_DEPLOYER_START_NONCE,
  predictStagingL2SystemAddresses,
} from '../services/staging-genesis';
import {
  STAGING_L1_CHAIN_ID,
  STAGING_L2_CHAIN_ID,
  STAGING_OPERATIONAL_ADDRESSES,
} from '../services/staging-network';
import { loadEncryptedSigningWallet } from '../services/secure-signing-wallet';

dotenv.config();

interface ForgeArtifact {
  abi: ethers.InterfaceAbi;
  bytecode: { object: string };
}

interface DeploymentRecord {
  address: string;
  transactionHash: string;
  blockNumber: string;
  runtimeCodeHash: string;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

async function main(): Promise<void> {
  if (process.env.STAGING_DEPLOYER_PRIVATE_KEY?.trim()) {
    throw new Error('Raw STAGING_DEPLOYER_PRIVATE_KEY is forbidden; use an encrypted keystore and password file');
  }
  const rpcUrl = required('STAGING_L2_BOOTSTRAP_RPC_URL');
  requireLoopbackRpc(rpcUrl);
  const l1Diamond = ethers.getAddress(required('STAGING_PREDICTED_L1_DIAMOND'));
  const output = resolve(process.env.STAGING_L2_BOOTSTRAP_MANIFEST || 'deployments/staging/l2-bootstrap.json');
  const provider = new ethers.JsonRpcProvider(rpcUrl, undefined, {
    staticNetwork: true,
    batchMaxCount: 1,
    cacheTimeout: -1,
  });
  try {
    const wallet = (await loadEncryptedWallet()).connect(provider);
    if (wallet.address !== ethers.getAddress(STAGING_OPERATIONAL_ADDRESSES.deployer)) {
      throw new Error(`Staging deployer mismatch expected=${STAGING_OPERATIONAL_ADDRESSES.deployer} actual=${wallet.address}`);
    }
    const network = await provider.getNetwork();
    if (network.chainId !== STAGING_L2_CHAIN_ID) {
      throw new Error(`Wrong staging L2 chain expected=${STAGING_L2_CHAIN_ID} actual=${network.chainId}`);
    }
    const [latestNonce, pendingNonce] = await Promise.all([
      provider.getTransactionCount(wallet.address, 'latest'),
      provider.getTransactionCount(wallet.address, 'pending'),
    ]);
    if (latestNonce !== STAGING_L2_DEPLOYER_START_NONCE || pendingNonce !== latestNonce) {
      throw new Error(`Staging deployer must begin at clean nonce zero latest=${latestNonce} pending=${pendingNonce}`);
    }

    const predicted = predictStagingL2SystemAddresses(wallet.address, latestNonce);
    const artifacts = {
      tokenFactory: loadArtifact(
        process.env.STAGING_L2_TOKEN_FACTORY_ARTIFACT
          || 'mainnet-contracts/out/L2TokenFactory.sol/L2TokenFactory.json',
      ),
      messagePasser: loadArtifact(
        process.env.STAGING_L2_MESSAGE_PASSER_ARTIFACT
          || 'mainnet-contracts/out/L2ToL1MessagePasser.sol/L2ToL1MessagePasser.json',
      ),
      bridge: loadArtifact(
        process.env.STAGING_L2_BRIDGE_ARTIFACT
          || 'mainnet-contracts/out/L2Bridge.sol/L2Bridge.json',
      ),
      gasOracle: loadArtifact(
        process.env.STAGING_L1_GAS_ORACLE_ARTIFACT
          || 'out/L1GasPriceOracle.sol/L1GasPriceOracle.json',
      ),
    };

    const tokenFactory = await deploy(
      provider,
      new ethers.ContractFactory(artifacts.tokenFactory.abi, artifacts.tokenFactory.bytecode.object, wallet),
      [predicted.l2Bridge, STAGING_L1_CHAIN_ID],
      predicted.l2TokenFactory,
      latestNonce,
    );
    const messagePasser = await deploy(
      provider,
      new ethers.ContractFactory(artifacts.messagePasser.abi, artifacts.messagePasser.bytecode.object, wallet),
      [STAGING_L1_CHAIN_ID, l1Diamond, predicted.l2Bridge],
      predicted.l2MessagePasser,
      latestNonce + 1,
    );
    const bridge = await deploy(
      provider,
      new ethers.ContractFactory(artifacts.bridge.abi, artifacts.bridge.bytecode.object, wallet),
      [STAGING_L1_CHAIN_ID, l1Diamond, predicted.l2TokenFactory, predicted.l2MessagePasser],
      predicted.l2Bridge,
      latestNonce + 2,
    );
    const gasOracle = await deploy(
      provider,
      new ethers.ContractFactory(artifacts.gasOracle.abi, artifacts.gasOracle.bytecode.object, wallet),
      [wallet.address, STAGING_OPERATIONAL_ADDRESSES.feeOracleUpdater, 1_100_000n, 500_000n],
      predicted.l1GasPriceOracle,
      latestNonce + 3,
    );

    const factoryView = new ethers.Contract(predicted.l2TokenFactory, artifacts.tokenFactory.abi, provider);
    const passerView = new ethers.Contract(predicted.l2MessagePasser, artifacts.messagePasser.abi, provider);
    const bridgeView = new ethers.Contract(predicted.l2Bridge, artifacts.bridge.abi, provider);
    const oracleView = new ethers.Contract(predicted.l1GasPriceOracle, artifacts.gasOracle.abi, provider);
    const [
      factoryBridge,
      factoryL1Chain,
      factoryL2Chain,
      passerL1Chain,
      passerL1Bridge,
      passerL2Bridge,
      bridgeL1Chain,
      bridgeL1Address,
      bridgeFactory,
      bridgePasser,
      oracleOwner,
      oracleUpdater,
      finalNonce,
    ] = await Promise.all([
      factoryView.BRIDGE(),
      factoryView.L1_CHAIN_ID(),
      factoryView.L2_CHAIN_ID(),
      passerView.L1_CHAIN_ID(),
      passerView.L1_BRIDGE(),
      passerView.L2_BRIDGE(),
      bridgeView.L1_CHAIN_ID(),
      bridgeView.L1_BRIDGE(),
      bridgeView.TOKEN_FACTORY(),
      bridgeView.MESSAGE_PASSER(),
      oracleView.owner(),
      oracleView.sequencer(),
      provider.getTransactionCount(wallet.address, 'latest'),
    ]);
    requireAddress(factoryBridge, predicted.l2Bridge, 'factory bridge');
    requireUint(factoryL1Chain, STAGING_L1_CHAIN_ID, 'factory L1 chain');
    requireUint(factoryL2Chain, STAGING_L2_CHAIN_ID, 'factory L2 chain');
    requireUint(passerL1Chain, STAGING_L1_CHAIN_ID, 'message passer L1 chain');
    requireAddress(passerL1Bridge, l1Diamond, 'message passer L1 bridge');
    requireAddress(passerL2Bridge, predicted.l2Bridge, 'message passer L2 bridge');
    requireUint(bridgeL1Chain, STAGING_L1_CHAIN_ID, 'bridge L1 chain');
    requireAddress(bridgeL1Address, l1Diamond, 'bridge L1 address');
    requireAddress(bridgeFactory, predicted.l2TokenFactory, 'bridge factory');
    requireAddress(bridgePasser, predicted.l2MessagePasser, 'bridge message passer');
    requireAddress(oracleOwner, wallet.address, 'gas oracle owner');
    requireAddress(oracleUpdater, STAGING_OPERATIONAL_ADDRESSES.feeOracleUpdater, 'gas oracle updater');
    if (finalNonce !== 4) throw new Error(`Unexpected staging deployer final nonce ${finalNonce}`);

    const manifest = {
      schema: 'teqoin.stagingL2BootstrapDeployment.v1',
      status: 'bootstrap-state-export-required',
      chainId: STAGING_L2_CHAIN_ID.toString(),
      l1ChainId: STAGING_L1_CHAIN_ID.toString(),
      l1Diamond,
      deployer: wallet.address,
      deployerStartNonce: latestNonce.toString(),
      deployerFinalNonce: finalNonce.toString(),
      contracts: {
        l2TokenFactory: tokenFactory,
        l2MessagePasser: messagePasser,
        l2Bridge: bridge,
        l1GasPriceOracle: gasOracle,
      },
      createdAt: new Date().toISOString(),
    };
    writePublicJsonAtomic(output, manifest);
    console.log(JSON.stringify({ ok: true, output, ...manifest }, null, 2));
  } finally {
    await provider.destroy();
  }
}

async function loadEncryptedWallet(): Promise<ethers.Wallet | ethers.HDNodeWallet> {
  return loadEncryptedSigningWallet(
    required('STAGING_DEPLOYER_KEYSTORE_FILE'),
    required('STAGING_DEPLOYER_KEYSTORE_PASSWORD_FILE'),
  );
}

function loadArtifact(path: string): ForgeArtifact {
  const absolute = resolve(path);
  const artifact = JSON.parse(readFileSync(absolute, 'utf8')) as ForgeArtifact;
  if (!Array.isArray(artifact.abi)) throw new Error(`Artifact ABI is missing: ${absolute}`);
  if (!artifact.bytecode?.object || artifact.bytecode.object === '0x') {
    throw new Error(`Artifact creation bytecode is missing: ${absolute}`);
  }
  return artifact;
}

async function deploy(
  provider: ethers.JsonRpcProvider,
  factory: ethers.ContractFactory,
  args: readonly unknown[],
  expectedAddress: string,
  nonce: number,
): Promise<DeploymentRecord> {
  // Bootstrap transactions are discarded after state extraction. A zero gas
  // price prevents Anvil from creating an unintended fee-recipient account in
  // the exported genesis allocation.
  const contract = await factory.deploy(...args, { nonce, gasPrice: 0n });
  const transaction = contract.deploymentTransaction();
  if (!transaction) throw new Error(`Missing deployment transaction for ${expectedAddress}`);
  if (transaction.nonce !== nonce) {
    throw new Error(`Deployment nonce mismatch expected=${nonce} actual=${transaction.nonce}`);
  }
  const receipt = await transaction.wait();
  if (!receipt || receipt.status !== 1) throw new Error(`Deployment failed for ${expectedAddress}`);
  const actual = await contract.getAddress();
  requireAddress(actual, expectedAddress, 'deterministic deployment');
  const code = await provider.getCode(actual, receipt.blockNumber);
  if (code === '0x') throw new Error(`Deployment produced no code at ${actual}`);
  return {
    address: ethers.getAddress(actual),
    transactionHash: receipt.hash,
    blockNumber: receipt.blockNumber.toString(),
    runtimeCodeHash: ethers.keccak256(code).toLowerCase(),
  };
}

function requireAddress(actual: unknown, expected: string, field: string): void {
  if (typeof actual !== 'string' || !ethers.isAddress(actual) || ethers.getAddress(actual) !== ethers.getAddress(expected)) {
    throw new Error(`${field} mismatch expected=${expected} actual=${String(actual)}`);
  }
}

function requireUint(actual: unknown, expected: bigint, field: string): void {
  if (BigInt(actual as ethers.BigNumberish) !== expected) {
    throw new Error(`${field} mismatch expected=${expected} actual=${String(actual)}`);
  }
}

function requireLoopbackRpc(value: string): void {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Staging bootstrap RPC must use HTTP(S)');
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname)) {
    throw new Error('Staging bootstrap RPC must be loopback or reached through an SSH tunnel');
  }
}

function writePublicJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 });
  renameSync(temporary, path);
  chmodSync(path, 0o644);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
