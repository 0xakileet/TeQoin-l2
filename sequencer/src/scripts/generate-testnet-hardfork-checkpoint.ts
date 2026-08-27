import * as dotenv from 'dotenv';
import { createHash } from 'crypto';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'fs';
import { dirname, resolve } from 'path';
import { ethers } from 'ethers';
import { HeliosFinalityService } from '../services/l1-finality.service';
import {
  CheckpointL1SourcePosition,
  EMPTY_CODE_HASH,
  EMPTY_TRIE_ROOT,
  GenesisActiveCheckpointUnsigned,
  HardforkCheckpointUnsigned,
  TEQOIN_REPLAY_REGISTRY_ADDRESS,
  TESTNET_CHECKPOINT_SCHEMA,
  TESTNET_GENESIS_CHECKPOINT_SCHEMA,
  TestnetHardforkCheckpointUnsigned,
  checkpointL2Anchor,
  hashAccountProof,
  signCheckpointWithSigner,
  sortForCanonicalJson,
  verifyCheckpoint,
} from '../services/testnet-hardfork-checkpoint';
import { loadEncryptedSigningWallet } from '../services/secure-signing-wallet';
import {
  STAGING_L2_CHAIN_ID,
  STAGING_OPERATIONAL_ADDRESSES,
} from '../services/staging-network';

dotenv.config();

type CheckpointMode = 'legacy-transition' | 'genesis-active';

interface RpcBlock {
  number: string;
  hash: string;
  parentHash: string;
  stateRoot: string;
  timestamp: string;
  gasLimit: string;
  baseFeePerGas: string | null;
  extraData: string;
}

interface RpcL1Block {
  number: string;
  hash: string;
  parentHash: string;
}

interface RpcProof {
  address: string;
  codeHash: string;
  storageHash: string;
  accountProof: string[];
}

interface GenesisAccount {
  balance?: string;
  nonce?: string;
  code?: string;
  storage?: Record<string, string>;
}

interface GenesisDocument {
  config?: Record<string, unknown> & { chainId?: string | number };
  alloc?: Record<string, GenesisAccount>;
}

type CheckpointBuildCommon = Omit<
  TestnetHardforkCheckpointUnsigned,
  'schema' | 'legacyEpoch' | 'proofBinding'
>;

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function checkpointMode(): CheckpointMode {
  const value = (process.env.TESTNET_HARDFORK_CHECKPOINT_MODE || 'legacy-transition').trim();
  if (value === 'legacy-transition' || value === 'genesis-active') return value;
  throw new Error('TESTNET_HARDFORK_CHECKPOINT_MODE must be legacy-transition or genesis-active');
}

async function main(): Promise<void> {
  const mode = checkpointMode();
  const rpcUrl = required('L2_RPC_URL');
  const l1RpcUrl = required('L1_RPC_URL');
  const heliosRpcUrl = required('L1_HELIOS_RPC_URL');
  const l1ChainId = BigInt(required('L1_CHAIN_ID'));
  const anchorL2Block = mode === 'genesis-active'
    ? 0n
    : BigInt(required('TESTNET_HARDFORK_TERMINAL_L2_BLOCK'));
  const scanStartL1Block = BigInt(required('L1_ORIGIN_SCAN_START_L1_BLOCK'));
  if (scanStartL1Block === 0n) throw new Error('L1_ORIGIN_SCAN_START_L1_BLOCK must be greater than zero');
  const messagePasser = required('CANDIDATE_L2_MESSAGE_PASSER_ADDRESS');
  const output = resolve(process.env.TESTNET_HARDFORK_CHECKPOINT_OUTPUT || 'deployments/testnet-hardfork-checkpoint.json');
  const provider = new ethers.JsonRpcProvider(rpcUrl, undefined, { staticNetwork: true });
  const l1Provider = new ethers.JsonRpcProvider(l1RpcUrl, undefined, { staticNetwork: true });
  const heliosProvider = new ethers.JsonRpcProvider(heliosRpcUrl, undefined, { staticNetwork: true });
  const systemConfigAddress = required('CANDIDATE_SYSTEM_CONFIG_ADDRESS');
  const systemConfig = new ethers.Contract(systemConfigAddress, [
    'function configVersion() view returns (uint256)',
    'function configHashAtVersion(uint256 version) view returns (bytes32)',
    'function originMaxTransactionsPerBlock() view returns (uint32)',
    'function originMaxGasPerBlock() view returns (uint64)',
    'function maxForcedCallGas() view returns (uint64)',
  ], l1Provider);

  try {
    const [network, l1Network] = await Promise.all([provider.getNetwork(), l1Provider.getNetwork()]);
    if (l1Network.chainId !== l1ChainId) throw new Error('Configured L1 chain ID does not match RPC');

    const finality = new HeliosFinalityService(
      heliosProvider,
      l1Provider,
      l1ChainId,
      boundedInteger(process.env.L1_FINALITY_MAX_AGE_SECONDS || '1800', 64, 86_400),
    );
    await finality.initialize();

    const [block, proof, code, l1Parent, finalizedL1, settlementCode] = await Promise.all([
      provider.send('eth_getBlockByNumber', [toQuantity(anchorL2Block), false]) as Promise<RpcBlock | null>,
      provider.send('eth_getProof', [messagePasser, [], toQuantity(anchorL2Block)]) as Promise<RpcProof>,
      provider.send('eth_getCode', [messagePasser, toQuantity(anchorL2Block)]) as Promise<string>,
      l1Provider.send('eth_getBlockByNumber', [toQuantity(scanStartL1Block - 1n), false]) as Promise<RpcL1Block | null>,
      finality.getFinalizedBlock(),
      l1Provider.send('eth_getCode', [required('L1_DIAMOND_ADDRESS'), toQuantity(scanStartL1Block)]) as Promise<string>,
    ]);
    if (!block || BigInt(block.number) !== anchorL2Block) throw new Error(`Missing checkpoint L2 block ${anchorL2Block}`);
    if (!l1Parent || BigInt(l1Parent.number) !== scanStartL1Block - 1n) {
      throw new Error('Missing L1-origin parent anchor block');
    }
    if (BigInt(finalizedL1.number) < scanStartL1Block) {
      throw new Error('L1-origin scan start is not authenticated-finalized by Helios');
    }
    if (!ethers.isHexString(settlementCode) || settlementCode === '0x') {
      throw new Error('Candidate settlement has no code at L1-origin scan start');
    }
    if (proof.address.toLowerCase() !== messagePasser.toLowerCase()) throw new Error('Message-passer proof address mismatch');
    if (!ethers.isHexString(code) || code === '0x') throw new Error('Candidate L2 message passer has no code at checkpoint block');
    if (ethers.keccak256(code).toLowerCase() !== proof.codeHash.toLowerCase()) {
      throw new Error('Message-passer proof code hash does not match canonical bytecode');
    }

    const [systemConfigVersionRaw, maxOriginTransactionsRaw, maxOriginGasRaw, maxForcedCallGasRaw] = await Promise.all([
      systemConfig.configVersion(),
      systemConfig.originMaxTransactionsPerBlock(),
      systemConfig.originMaxGasPerBlock(),
      systemConfig.maxForcedCallGas(),
    ]);
    const systemConfigVersion = BigInt(systemConfigVersionRaw);
    const systemConfigHash = String(await systemConfig.configHashAtVersion(systemConfigVersion)).toLowerCase();
    validateOriginLimits(
      BigInt(maxOriginTransactionsRaw),
      BigInt(maxOriginGasRaw),
      BigInt(maxForcedCallGasRaw),
    );

    const signingWallet = await loadCheckpointSigningWallet(mode);
    const signingAddress = ethers.getAddress(await signingWallet.getAddress());
    if (
      mode === 'genesis-active'
      && network.chainId === STAGING_L2_CHAIN_ID
      && signingAddress !== ethers.getAddress(STAGING_OPERATIONAL_ADDRESSES.checkpointSigner)
    ) {
      throw new Error(
        `Staging checkpoint signer mismatch expected=${STAGING_OPERATIONAL_ADDRESSES.checkpointSigner} actual=${signingAddress}`,
      );
    }
    const common = {
      epochId: required('TESTNET_HARDFORK_EPOCH_ID'),
      postFork: {
        activationL2Block: mode === 'genesis-active' ? '0' : (anchorL2Block + 1n).toString(),
        l1ChainId: l1ChainId.toString(),
        settlementContract: required('L1_DIAMOND_ADDRESS'),
        systemConfig: systemConfigAddress,
        systemConfigVersion: systemConfigVersion.toString(),
        systemConfigHash,
        l2Bridge: required('L2_BRIDGE_ADDRESS'),
        l2MessagePasser: ethers.getAddress(messagePasser),
        l2MessagePasserCodeHash: proof.codeHash.toLowerCase(),
        l2MessagePasserStorageRoot: proof.storageHash.toLowerCase(),
        headerVersion: 5 as const,
        codecVersion: 3 as const,
        compressionVersion: 1 as const,
        requiredDaModeFromBatchOne: 'blob' as const,
      },
      l1Origin: {
        scanStartL1Block: scanStartL1Block.toString(),
        scanStartL1ParentHash: l1Parent.hash.toLowerCase(),
        previousDepositSource: mode === 'genesis-active' ? null : optionalPreviousDepositSource(),
        forcedQueueStart: required('L1_ORIGIN_FORCED_QUEUE_START'),
        selectionPolicy: 'forced-reserved-then-deposit-fifo-v1' as const,
        transactionOrder: 'deposit-then-forced-then-user-v1' as const,
        userTransactionPolicy: 'fill-after-origin-v1' as const,
      },
      createdAt: new Date().toISOString(),
      signer: signingAddress.toLowerCase(),
    };

    const unsigned: HardforkCheckpointUnsigned = mode === 'genesis-active'
      ? buildGenesisCheckpoint(common, network.chainId, block, proof)
      : buildLegacyCheckpoint(common, network.chainId, anchorL2Block, block, proof);
    const checkpoint = await signCheckpointWithSigner(unsigned, signingWallet);
    verifyCheckpoint(checkpoint);

    // Re-read the anchor after proof construction. A moving or rewound RPC
    // must never produce a checkpoint silently.
    const anchorAgain = await provider.send(
      'eth_getBlockByNumber',
      [toQuantity(anchorL2Block), false],
    ) as RpcBlock | null;
    if (
      !anchorAgain
      || anchorAgain.hash.toLowerCase() !== block.hash.toLowerCase()
      || anchorAgain.stateRoot.toLowerCase() !== block.stateRoot.toLowerCase()
    ) throw new Error('Checkpoint L2 anchor changed while generating manifest');

    mkdirSync(dirname(output), { recursive: true });
    const temporary = `${output}.tmp-${process.pid}`;
    writeFileSync(temporary, `${JSON.stringify(checkpoint, null, 2)}\n`, { mode: 0o644 });
    renameSync(temporary, output);
    chmodSync(output, 0o644);
    const anchor = checkpointL2Anchor(checkpoint);
    console.log(JSON.stringify({
      ok: true,
      mode: anchor.mode,
      output,
      epochId: checkpoint.epochId,
      anchorL2Block: anchor.blockNumber.toString(),
      firstRuleL2Block: mode === 'genesis-active' ? '1' : checkpoint.postFork.activationL2Block,
      anchorBlockHash: anchor.blockHash,
      anchorStateRoot: anchor.stateRoot,
      messagePasserStorageRoot: checkpoint.postFork.l2MessagePasserStorageRoot,
      l1OriginScanStartBlock: checkpoint.l1Origin.scanStartL1Block,
      l1OriginScanStartParentHash: checkpoint.l1Origin.scanStartL1ParentHash,
      authenticatedFinalizedL1Block: BigInt(finalizedL1.number).toString(),
      heliosCheckpoint: finalizedL1.checkpoint,
      systemConfigVersion: checkpoint.postFork.systemConfigVersion,
      systemConfigHash: checkpoint.postFork.systemConfigHash,
      manifestHash: checkpoint.manifestHash,
      signer: checkpoint.signer,
    }, null, 2));
  } finally {
    await Promise.all([provider.destroy(), l1Provider.destroy(), heliosProvider.destroy()]);
  }
}

async function loadCheckpointSigningWallet(
  mode: CheckpointMode,
): Promise<ethers.Wallet | ethers.HDNodeWallet> {
  const rawPrivateKey = process.env.CHECKPOINT_SIGNER_PRIVATE_KEY?.trim();
  const keystoreFile = process.env.CHECKPOINT_SIGNER_KEYSTORE_FILE?.trim();
  const passwordFile = process.env.CHECKPOINT_SIGNER_KEYSTORE_PASSWORD_FILE?.trim();

  if (mode === 'genesis-active' && rawPrivateKey) {
    throw new Error(
      'Raw CHECKPOINT_SIGNER_PRIVATE_KEY is forbidden for genesis-active releases; use an encrypted keystore',
    );
  }
  if (keystoreFile || passwordFile) {
    if (rawPrivateKey) throw new Error('Configure either an encrypted checkpoint signer or a raw legacy key, not both');
    if (!keystoreFile || !passwordFile) {
      throw new Error('Checkpoint signer keystore and password file must both be configured');
    }
    return loadEncryptedSigningWallet(keystoreFile, passwordFile);
  }
  if (mode === 'genesis-active') {
    throw new Error('Genesis-active checkpoint signing requires an encrypted signer keystore');
  }
  return new ethers.Wallet(required('CHECKPOINT_SIGNER_PRIVATE_KEY'));
}

function buildLegacyCheckpoint(
  common: CheckpointBuildCommon,
  l2ChainId: bigint,
  terminalBlock: bigint,
  block: RpcBlock,
  proof: RpcProof,
): TestnetHardforkCheckpointUnsigned {
  return {
    ...common,
    schema: TESTNET_CHECKPOINT_SCHEMA,
    legacyEpoch: {
      label: process.env.TESTNET_LEGACY_EPOCH_LABEL || 'teqoin-testnet-legacy-v1',
      l2ChainId: l2ChainId.toString(),
      firstBlock: '0',
      terminalBlock: terminalBlock.toString(),
      terminalBlockHash: block.hash.toLowerCase(),
      terminalStateRoot: block.stateRoot.toLowerCase(),
      terminalTimestamp: BigInt(block.timestamp).toString(),
      historyAvailability: 'legacy-explorer-and-archive-only',
    },
    proofBinding: {
      terminalBlockHash: block.hash.toLowerCase(),
      messagePasserAccountProofHash: hashAccountProof(proof.accountProof),
    },
  };
}

function buildGenesisCheckpoint(
  common: CheckpointBuildCommon,
  l2ChainId: bigint,
  block: RpcBlock,
  proof: RpcProof,
): GenesisActiveCheckpointUnsigned {
  if (BigInt(block.number) !== 0n || block.parentHash.toLowerCase() !== ethers.ZeroHash) {
    throw new Error('Genesis-active checkpoint requires canonical block zero');
  }
  if (!block.baseFeePerGas) throw new Error('Genesis-active chain must configure EIP-1559 base fee at block zero');
  const genesisPath = resolve(required('TESTNET_GENESIS_FILE'));
  const genesisBytes = readFileSync(genesisPath);
  const genesis = JSON.parse(genesisBytes.toString('utf8')) as GenesisDocument;
  if (!genesis.config || !genesis.alloc || genesis.config.chainId === undefined) {
    throw new Error('Genesis file must contain config.chainId and alloc');
  }
  if (BigInt(genesis.config.chainId) !== l2ChainId) throw new Error('Genesis file chain ID does not match L2 RPC');
  assertReplayRegistryAllocation(genesis.alloc);

  const genesisFileSha256 = `0x${createHash('sha256').update(genesisBytes).digest('hex')}`;
  const chainConfigHash = canonicalObjectHash(genesis.config);
  const allocHash = canonicalObjectHash(genesis.alloc);
  return {
    ...common,
    schema: TESTNET_GENESIS_CHECKPOINT_SCHEMA,
    postFork: {
      ...common.postFork,
      activationL2Block: '0',
      firstRuleL2Block: '1',
    },
    genesisEpoch: {
      label: process.env.TESTNET_GENESIS_EPOCH_LABEL || 'teqoin-private-testnet2-genesis-v1',
      l2ChainId: l2ChainId.toString(),
      blockNumber: '0',
      blockHash: block.hash.toLowerCase(),
      parentHash: block.parentHash.toLowerCase(),
      stateRoot: block.stateRoot.toLowerCase(),
      timestamp: BigInt(block.timestamp).toString(),
      gasLimit: BigInt(block.gasLimit).toString(),
      baseFeePerGas: BigInt(block.baseFeePerGas).toString(),
      extraDataHash: ethers.keccak256(block.extraData).toLowerCase(),
      genesisFileSha256,
      chainConfigHash,
      allocHash,
      historyAvailability: 'canonical-from-genesis',
    },
    replayProtection: {
      address: TEQOIN_REPLAY_REGISTRY_ADDRESS,
      nonce: '1',
      balance: '0',
      codeHash: EMPTY_CODE_HASH,
      storageRoot: EMPTY_TRIE_ROOT,
    },
    proofBinding: {
      genesisBlockHash: block.hash.toLowerCase(),
      genesisFileSha256,
      messagePasserAccountProofHash: hashAccountProof(proof.accountProof),
    },
  };
}

function assertReplayRegistryAllocation(alloc: Record<string, GenesisAccount>): void {
  const entry = Object.entries(alloc).find(([address]) => (
    `0x${address.replace(/^0x/i, '')}`.toLowerCase() === TEQOIN_REPLAY_REGISTRY_ADDRESS.toLowerCase()
  ));
  if (!entry) throw new Error(`Genesis must reserve replay registry ${TEQOIN_REPLAY_REGISTRY_ADDRESS}`);
  const account = entry[1];
  if (parseGenesisQuantity(account.nonce ?? '0') !== 1n || parseGenesisQuantity(account.balance ?? '0') !== 0n) {
    throw new Error('Replay registry genesis allocation must have nonce 1 and zero balance');
  }
  if (account.code && account.code !== '0x' && account.code !== '0x0') {
    throw new Error('Replay registry genesis allocation must not contain code');
  }
  if (account.storage && Object.keys(account.storage).length !== 0) {
    throw new Error('Replay registry genesis allocation must have empty storage');
  }
}

function canonicalObjectHash(value: unknown): string {
  return ethers.keccak256(
    ethers.toUtf8Bytes(JSON.stringify(sortForCanonicalJson(value))),
  ).toLowerCase();
}

function parseGenesisQuantity(value: string): bigint {
  if (!/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(value)) throw new Error(`Invalid genesis quantity ${value}`);
  return BigInt(value);
}

function optionalPreviousDepositSource(): CheckpointL1SourcePosition | null {
  const raw = process.env.L1_ORIGIN_PREVIOUS_DEPOSIT_SOURCE_JSON?.trim();
  if (!raw) return null;
  return JSON.parse(raw) as CheckpointL1SourcePosition;
}

function toQuantity(value: bigint): string {
  if (value < 0n) throw new Error('Negative block number');
  return `0x${value.toString(16)}`;
}

function validateOriginLimits(maxTransactions: bigint, maxGas: bigint, maxForcedCallGas: bigint): void {
  if (maxTransactions < 2n || maxTransactions > 256n) {
    throw new Error('SystemConfig L1-origin transaction limit is outside the consensus range');
  }
  if (maxGas < maxForcedCallGas * 2n || maxGas > 100_000_000n) {
    throw new Error('SystemConfig L1-origin gas budget cannot admit two maximum forced calls');
  }
  if (maxForcedCallGas < 21_000n || maxForcedCallGas > 5_000_000n) {
    throw new Error('SystemConfig forced-call gas limit is outside the consensus range');
  }
}

function boundedInteger(value: string, minimum: number, maximum: number): number {
  if (!/^[0-9]+$/.test(value)) throw new Error('Expected an integer');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`Integer must be between ${minimum} and ${maximum}`);
  }
  return parsed;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
