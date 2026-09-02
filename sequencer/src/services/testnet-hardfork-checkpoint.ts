import { readFileSync } from 'fs';
import { ethers } from 'ethers';
import { firstRuleL2Block } from './testnet-hardfork-activation';

export const TESTNET_CHECKPOINT_SCHEMA = 'teqoin.testnetHardforkCheckpoint.v4' as const;
export const TESTNET_GENESIS_CHECKPOINT_SCHEMA = 'teqoin.testnetHardforkCheckpoint.v5' as const;
export const TEQOIN_REPLAY_REGISTRY_ADDRESS = '0x42000000000000000000000000000000000000fe' as const;
export const EMPTY_CODE_HASH = ethers.keccak256('0x').toLowerCase();
export const EMPTY_TRIE_ROOT = ethers.keccak256('0x80').toLowerCase();

export interface CheckpointL1SourcePosition {
  blockNumber: string;
  transactionIndex: string;
  logIndex: string;
  blockHash: string;
  transactionHash: string;
}

interface CheckpointPostForkCommon {
  activationL2Block: string;
  l1ChainId: string;
  settlementContract: string;
  systemConfig: string;
  systemConfigVersion: string;
  systemConfigHash: string;
  l2Bridge: string;
  l2MessagePasser: string;
  l2MessagePasserCodeHash: string;
  l2MessagePasserStorageRoot: string;
  headerVersion: 5;
  codecVersion: 3;
  compressionVersion: 1;
  requiredDaModeFromBatchOne: 'blob';
}

interface CheckpointL1Origin {
  scanStartL1Block: string;
  scanStartL1ParentHash: string;
  previousDepositSource: CheckpointL1SourcePosition | null;
  forcedQueueStart: string;
  selectionPolicy: 'forced-reserved-then-deposit-fifo-v1';
  transactionOrder: 'deposit-then-forced-then-user-v1';
  userTransactionPolicy: 'fill-after-origin-v1';
}

interface CheckpointUnsignedCommon {
  epochId: string;
  l1Origin: CheckpointL1Origin;
  createdAt: string;
  signer: string;
}

/** Legacy testnet-1 transition checkpoint. Kept readable for migration audit. */
export interface TestnetHardforkCheckpointUnsigned extends CheckpointUnsignedCommon {
  schema: typeof TESTNET_CHECKPOINT_SCHEMA;
  legacyEpoch: {
    label: string;
    l2ChainId: string;
    firstBlock: '0';
    terminalBlock: string;
    terminalBlockHash: string;
    terminalStateRoot: string;
    terminalTimestamp: string;
    historyAvailability: 'legacy-explorer-and-archive-only';
  };
  postFork: CheckpointPostForkCommon;
  proofBinding: {
    terminalBlockHash: string;
    messagePasserAccountProofHash: string;
  };
}

/**
 * Clean staging/mainnet-style checkpoint. Activation marker zero means the
 * protocol rules are enabled from genesis and block one is the first rule-active
 * execution block. There is deliberately no legacy epoch in this schema.
 */
export interface GenesisActiveCheckpointUnsigned extends CheckpointUnsignedCommon {
  schema: typeof TESTNET_GENESIS_CHECKPOINT_SCHEMA;
  genesisEpoch: {
    label: string;
    l2ChainId: string;
    blockNumber: '0';
    blockHash: string;
    parentHash: string;
    stateRoot: string;
    timestamp: string;
    gasLimit: string;
    baseFeePerGas: string;
    extraDataHash: string;
    genesisFileSha256: string;
    chainConfigHash: string;
    allocHash: string;
    historyAvailability: 'canonical-from-genesis';
  };
  postFork: CheckpointPostForkCommon & {
    activationL2Block: '0';
    firstRuleL2Block: '1';
  };
  replayProtection: {
    address: typeof TEQOIN_REPLAY_REGISTRY_ADDRESS;
    nonce: '1';
    balance: '0';
    codeHash: string;
    storageRoot: string;
  };
  proofBinding: {
    genesisBlockHash: string;
    genesisFileSha256: string;
    messagePasserAccountProofHash: string;
  };
}

interface SignedCheckpointFields {
  manifestHash: string;
  signature: string;
}

export type HardforkCheckpointUnsigned =
  | TestnetHardforkCheckpointUnsigned
  | GenesisActiveCheckpointUnsigned;
export type TestnetHardforkCheckpoint = TestnetHardforkCheckpointUnsigned & SignedCheckpointFields;
export type GenesisActiveCheckpoint = GenesisActiveCheckpointUnsigned & SignedCheckpointFields;
export type HardforkCheckpoint = TestnetHardforkCheckpoint | GenesisActiveCheckpoint;

export interface CheckpointL2Anchor {
  mode: 'legacy-transition' | 'genesis-active';
  l2ChainId: bigint;
  blockNumber: bigint;
  blockHash: string;
  stateRoot: string;
  timestamp: bigint;
}

export function isGenesisActiveCheckpoint(
  checkpoint: HardforkCheckpointUnsigned | HardforkCheckpoint,
): checkpoint is GenesisActiveCheckpointUnsigned | GenesisActiveCheckpoint {
  return checkpoint.schema === TESTNET_GENESIS_CHECKPOINT_SCHEMA;
}

export function checkpointL2Anchor(
  checkpoint: HardforkCheckpointUnsigned | HardforkCheckpoint,
): CheckpointL2Anchor {
  if (isGenesisActiveCheckpoint(checkpoint)) {
    return {
      mode: 'genesis-active',
      l2ChainId: BigInt(checkpoint.genesisEpoch.l2ChainId),
      blockNumber: 0n,
      blockHash: checkpoint.genesisEpoch.blockHash.toLowerCase(),
      stateRoot: checkpoint.genesisEpoch.stateRoot.toLowerCase(),
      timestamp: BigInt(checkpoint.genesisEpoch.timestamp),
    };
  }
  return {
    mode: 'legacy-transition',
    l2ChainId: BigInt(checkpoint.legacyEpoch.l2ChainId),
    blockNumber: BigInt(checkpoint.legacyEpoch.terminalBlock),
    blockHash: checkpoint.legacyEpoch.terminalBlockHash.toLowerCase(),
    stateRoot: checkpoint.legacyEpoch.terminalStateRoot.toLowerCase(),
    timestamp: BigInt(checkpoint.legacyEpoch.terminalTimestamp),
  };
}

export function checkpointFirstRuleL2Block(
  checkpoint: HardforkCheckpointUnsigned | HardforkCheckpoint,
): bigint {
  const activation = BigInt(checkpoint.postFork.activationL2Block);
  const first = firstRuleL2Block(activation);
  if (isGenesisActiveCheckpoint(checkpoint) && BigInt(checkpoint.postFork.firstRuleL2Block) !== first) {
    throw new Error('Genesis checkpoint first-rule block is inconsistent with activation');
  }
  return first;
}

export function canonicalCheckpointPayload(value: HardforkCheckpointUnsigned): string {
  return JSON.stringify(sortForCanonicalJson(value));
}

export function checkpointManifestHash(value: HardforkCheckpointUnsigned): string {
  return ethers.keccak256(ethers.toUtf8Bytes(canonicalCheckpointPayload(value))).toLowerCase();
}

export async function signCheckpoint<T extends HardforkCheckpointUnsigned>(
  unsigned: T,
  privateKey: string,
): Promise<T & SignedCheckpointFields> {
  return signCheckpointWithSigner(unsigned, new ethers.Wallet(privateKey));
}

export async function signCheckpointWithSigner<T extends HardforkCheckpointUnsigned>(
  unsigned: T,
  wallet: ethers.Signer,
): Promise<T & SignedCheckpointFields> {
  validateUnsignedCheckpoint(unsigned);
  const signer = (await wallet.getAddress()).toLowerCase();
  if (signer !== unsigned.signer.toLowerCase()) {
    throw new Error(`Checkpoint signer mismatch expected=${unsigned.signer} actual=${signer}`);
  }
  const manifestHash = checkpointManifestHash(unsigned);
  const signature = await wallet.signMessage(ethers.getBytes(manifestHash));
  return { ...unsigned, manifestHash, signature };
}

export function verifyCheckpoint(
  checkpoint: HardforkCheckpoint,
  expectedManifestHash?: string,
): void {
  const { manifestHash, signature, ...unsigned } = checkpoint;
  validateUnsignedCheckpoint(unsigned as HardforkCheckpointUnsigned);
  const computed = checkpointManifestHash(unsigned as HardforkCheckpointUnsigned);
  if (computed !== manifestHash.toLowerCase()) {
    throw new Error(`Checkpoint manifest hash mismatch expected=${manifestHash} actual=${computed}`);
  }
  if (expectedManifestHash && computed !== expectedManifestHash.toLowerCase()) {
    throw new Error(`Checkpoint does not match pinned hash ${expectedManifestHash}`);
  }
  const recovered = ethers.verifyMessage(ethers.getBytes(computed), signature);
  if (recovered.toLowerCase() !== checkpoint.signer.toLowerCase()) {
    throw new Error(`Checkpoint signature mismatch signer=${checkpoint.signer} recovered=${recovered}`);
  }
}

export function loadAndVerifyCheckpoint(
  path: string,
  expectedManifestHash?: string,
): HardforkCheckpoint {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as HardforkCheckpoint;
  verifyCheckpoint(parsed, expectedManifestHash);
  return parsed;
}

export function hashAccountProof(accountProof: readonly string[]): string {
  if (!Array.isArray(accountProof) || accountProof.length === 0) {
    throw new Error('Checkpoint requires a non-empty EIP-1186 account proof');
  }
  const nodes = accountProof.map((node) => {
    if (!ethers.isHexString(node)) throw new Error('Invalid EIP-1186 account proof node');
    return ethers.keccak256(node);
  });
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['bytes32[]'], [nodes])).toLowerCase();
}

function validateUnsignedCheckpoint(value: HardforkCheckpointUnsigned): void {
  if (!value || typeof value !== 'object') throw new Error('Checkpoint must be an object');
  if (
    value.schema !== TESTNET_CHECKPOINT_SCHEMA
    && value.schema !== TESTNET_GENESIS_CHECKPOINT_SCHEMA
  ) throw new Error(`Unsupported checkpoint schema ${(value as { schema?: unknown }).schema}`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value.epochId)) throw new Error('Invalid checkpoint epoch id');
  if (!ethers.isAddress(value.signer)) throw new Error('Invalid checkpoint signer');

  validatePostFork(value.postFork);
  validateL1Origin(value.l1Origin);

  if (isGenesisActiveCheckpoint(value)) validateGenesisCheckpoint(value);
  else validateLegacyCheckpoint(value);

  if (!Number.isFinite(Date.parse(value.createdAt))) throw new Error('Invalid checkpoint creation timestamp');
}

function validateLegacyCheckpoint(value: TestnetHardforkCheckpointUnsigned): void {
  const terminal = canonicalUint(value.legacyEpoch.terminalBlock, 'legacyEpoch.terminalBlock');
  const activation = canonicalUint(value.postFork.activationL2Block, 'postFork.activationL2Block');
  if (activation === 0n || activation !== terminal + 1n) {
    throw new Error('Legacy checkpoint activation must be exactly terminal block + 1');
  }
  canonicalPositiveUint(value.legacyEpoch.l2ChainId, 'legacyEpoch.l2ChainId');
  canonicalUint(value.legacyEpoch.terminalTimestamp, 'legacyEpoch.terminalTimestamp');
  requireHash(value.legacyEpoch.terminalBlockHash, 'legacyEpoch.terminalBlockHash');
  requireHash(value.legacyEpoch.terminalStateRoot, 'legacyEpoch.terminalStateRoot');
  requireHash(value.proofBinding.terminalBlockHash, 'proofBinding.terminalBlockHash');
  requireHash(value.proofBinding.messagePasserAccountProofHash, 'proofBinding.messagePasserAccountProofHash');
  if (value.proofBinding.terminalBlockHash.toLowerCase() !== value.legacyEpoch.terminalBlockHash.toLowerCase()) {
    throw new Error('Checkpoint proof is not bound to the terminal block');
  }
  if (value.legacyEpoch.historyAvailability !== 'legacy-explorer-and-archive-only') {
    throw new Error('Checkpoint must explicitly identify the legacy history availability boundary');
  }
  if ('genesisEpoch' in value || 'replayProtection' in value) {
    throw new Error('Legacy checkpoint cannot contain genesis-active fields');
  }
}

function validateGenesisCheckpoint(value: GenesisActiveCheckpointUnsigned): void {
  if ('legacyEpoch' in value) throw new Error('Genesis-active checkpoint cannot contain a legacy epoch');
  if (value.postFork.activationL2Block !== '0' || value.postFork.firstRuleL2Block !== '1') {
    throw new Error('Genesis-active checkpoint requires activation 0 and first-rule block 1');
  }
  canonicalPositiveUint(value.genesisEpoch.l2ChainId, 'genesisEpoch.l2ChainId');
  if (value.genesisEpoch.blockNumber !== '0') throw new Error('Genesis checkpoint anchor must be block zero');
  requireHash(value.genesisEpoch.blockHash, 'genesisEpoch.blockHash');
  requireHash(value.genesisEpoch.stateRoot, 'genesisEpoch.stateRoot');
  requireHash(value.genesisEpoch.extraDataHash, 'genesisEpoch.extraDataHash');
  requireHash(value.genesisEpoch.genesisFileSha256, 'genesisEpoch.genesisFileSha256');
  requireHash(value.genesisEpoch.chainConfigHash, 'genesisEpoch.chainConfigHash');
  requireHash(value.genesisEpoch.allocHash, 'genesisEpoch.allocHash');
  if (!ethers.isHexString(value.genesisEpoch.parentHash, 32) || value.genesisEpoch.parentHash !== ethers.ZeroHash) {
    throw new Error('Genesis block parent hash must be zero');
  }
  canonicalUint(value.genesisEpoch.timestamp, 'genesisEpoch.timestamp');
  const gasLimit = canonicalUint(value.genesisEpoch.gasLimit, 'genesisEpoch.gasLimit');
  if (gasLimit < 21_000n || gasLimit > 100_000_000n) throw new Error('Genesis gas limit is outside the supported range');
  canonicalUint(value.genesisEpoch.baseFeePerGas, 'genesisEpoch.baseFeePerGas');
  if (value.genesisEpoch.historyAvailability !== 'canonical-from-genesis') {
    throw new Error('Genesis checkpoint must declare canonical history from genesis');
  }

  const replay = value.replayProtection;
  if (replay.address.toLowerCase() !== TEQOIN_REPLAY_REGISTRY_ADDRESS.toLowerCase()) {
    throw new Error('Genesis checkpoint replay registry address mismatch');
  }
  if (replay.nonce !== '1' || replay.balance !== '0') {
    throw new Error('Genesis replay registry must start with nonce 1 and zero balance');
  }
  if (replay.codeHash.toLowerCase() !== EMPTY_CODE_HASH || replay.storageRoot.toLowerCase() !== EMPTY_TRIE_ROOT) {
    throw new Error('Genesis replay registry must have empty code and storage');
  }

  requireHash(value.proofBinding.genesisBlockHash, 'proofBinding.genesisBlockHash');
  requireHash(value.proofBinding.genesisFileSha256, 'proofBinding.genesisFileSha256');
  requireHash(value.proofBinding.messagePasserAccountProofHash, 'proofBinding.messagePasserAccountProofHash');
  if (value.proofBinding.genesisBlockHash.toLowerCase() !== value.genesisEpoch.blockHash.toLowerCase()) {
    throw new Error('Checkpoint proof is not bound to the genesis block');
  }
  if (value.proofBinding.genesisFileSha256.toLowerCase() !== value.genesisEpoch.genesisFileSha256.toLowerCase()) {
    throw new Error('Checkpoint proof is not bound to the genesis file');
  }
  if (value.l1Origin.previousDepositSource !== null) {
    throw new Error('Genesis-active checkpoint cannot inherit a deposit cursor');
  }
}

function validatePostFork(value: CheckpointPostForkCommon): void {
  canonicalUint(value.activationL2Block, 'postFork.activationL2Block');
  canonicalPositiveUint(value.l1ChainId, 'postFork.l1ChainId');
  const systemConfigVersion = canonicalUint(value.systemConfigVersion, 'postFork.systemConfigVersion');
  if (systemConfigVersion === 0n) throw new Error('Checkpoint SystemConfig version must be non-zero');
  requireHash(value.l2MessagePasserCodeHash, 'postFork.l2MessagePasserCodeHash');
  requireHash(value.l2MessagePasserStorageRoot, 'postFork.l2MessagePasserStorageRoot');
  requireHash(value.systemConfigHash, 'postFork.systemConfigHash');
  for (const [field, address] of Object.entries({
    settlementContract: value.settlementContract,
    systemConfig: value.systemConfig,
    l2Bridge: value.l2Bridge,
    l2MessagePasser: value.l2MessagePasser,
  })) {
    if (!ethers.isAddress(address) || address === ethers.ZeroAddress) throw new Error(`Invalid checkpoint ${field}`);
  }
  if (
    value.headerVersion !== 5
    || value.codecVersion !== 3
    || value.compressionVersion !== 1
    || value.requiredDaModeFromBatchOne !== 'blob'
  ) throw new Error('Checkpoint consensus versions are not Header V5 / Codec V3 / zstd / Blob');
}

function validateL1Origin(value: CheckpointL1Origin): void {
  const scanStart = canonicalUint(value.scanStartL1Block, 'l1Origin.scanStartL1Block');
  if (scanStart === 0n) throw new Error('L1-origin scan must have a non-genesis parent anchor');
  canonicalUint(value.forcedQueueStart, 'l1Origin.forcedQueueStart');
  requireHash(value.scanStartL1ParentHash, 'l1Origin.scanStartL1ParentHash');
  if (
    value.selectionPolicy !== 'forced-reserved-then-deposit-fifo-v1'
    || value.transactionOrder !== 'deposit-then-forced-then-user-v1'
    || value.userTransactionPolicy !== 'fill-after-origin-v1'
  ) throw new Error('Checkpoint L1-origin selection policy is unsupported');
  if (value.previousDepositSource) {
    const source = value.previousDepositSource;
    const sourceBlock = canonicalUint(source.blockNumber, 'l1Origin.previousDepositSource.blockNumber');
    if (sourceBlock >= scanStart) throw new Error('Previous deposit cursor must precede the post-fork L1 scan range');
    const transactionIndex = canonicalUint(source.transactionIndex, 'l1Origin.previousDepositSource.transactionIndex');
    const logIndex = canonicalUint(source.logIndex, 'l1Origin.previousDepositSource.logIndex');
    if (transactionIndex > BigInt(0xffffffff) || logIndex > BigInt(0xffffffff)) {
      throw new Error('Previous deposit cursor index exceeds uint32');
    }
    requireHash(source.blockHash, 'l1Origin.previousDepositSource.blockHash');
    requireHash(source.transactionHash, 'l1Origin.previousDepositSource.transactionHash');
  }
}

function canonicalPositiveUint(value: string, field: string): bigint {
  const parsed = canonicalUint(value, field);
  if (parsed === 0n) throw new Error(`${field} must be non-zero`);
  return parsed;
}

function canonicalUint(value: string, field: string): bigint {
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) throw new Error(`${field} must be canonical decimal`);
  return BigInt(value);
}

function requireHash(value: string, field: string): void {
  if (!ethers.isHexString(value, 32) || value === ethers.ZeroHash) throw new Error(`${field} must be non-zero bytes32`);
}

export function sortForCanonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortForCanonicalJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, nested]) => [key, sortForCanonicalJson(nested)]),
    );
  }
  return value;
}
