import { ethers } from 'ethers';

const CONFIG_ACTIVATIONS_SLOT = 12n;
const CONFIG_SNAPSHOTS_SLOT = 13n;
const SNAPSHOT_STORAGE_SLOTS = 11;
const MAX_CONFIG_ACTIVATIONS = 65_536;

const SYSTEM_CONFIG_HINTS = new ethers.Interface([
  'function configVersionForBatch(uint256 batchNumber) view returns (uint256)',
  'function configHashAtVersion(uint256 version) view returns (bytes32)',
]);

export interface JsonRpcProviderLike {
  send(method: string, params: unknown[]): Promise<unknown>;
}

export interface NativeSystemConfigV4Proof {
  verifySystemConfigV4ProofJson(requestJson: string): string;
}

export interface AuthenticatedL1Header {
  number: bigint;
  hash: string;
  stateRoot: string;
  timestamp: bigint;
  gasLimit: bigint;
  prevRandao: string;
  parentBeaconBlockRoot: string;
}

export interface EngineConfigEnvelope {
  batchNumber: bigint;
  configVersion: bigint;
  configHash: string;
  l2BlockGasLimit: bigint;
  l2BlockTimeSeconds: bigint;
  maxSequencerDriftSeconds: bigint;
  maxL1OriginLagBlocks: bigint;
}

export interface AuthenticatedDerivationConfig {
  activationBatch: bigint;
  blocksPerBatch: bigint;
  originMaxTransactionsPerBlock: number;
  originMaxGasPerBlock: bigint;
  maxForcedCallGas: bigint;
  batchCodecVersion: bigint;
  batchCompressionVersion: bigint;
  challengePeriod: bigint;
  forcedInclusionWindow: bigint;
  forcedInclusionFee: bigint;
  proposerBond: bigint;
  l1BaseFeeScalar: bigint;
  blobBaseFeeScalar: bigint;
  guardian: string;
  daPolicyCount: bigint;
  daPolicyHistoryHash: string;
}

export interface AuthenticatedSystemConfigV4 {
  schema: 'teqoin-authenticated-system-config-v4-v1';
  l1Header: AuthenticatedL1Header;
  engineConfig: EngineConfigEnvelope;
  derivationConfig: AuthenticatedDerivationConfig;
}

interface RpcBlock {
  number: string;
  hash: string;
  parentHash: string;
  stateRoot: string;
  timestamp: string;
  mixHash?: string;
  prevRandao?: string;
  parentBeaconBlockRoot?: string | null;
}

interface RpcAccountProof {
  address: string;
  nonce: string;
  balance: string;
  storageHash: string;
  codeHash: string;
  accountProof: string[];
  storageProof: Array<{ key: string; value: string; proof: string[] }>;
}

interface NativeProofResponse {
  schema: string;
  l1Header: Record<string, string>;
  engineConfig: Record<string, string>;
  derivationConfig: Record<string, string>;
}

export interface SystemConfigProofRequest {
  batchNumber: bigint;
  l1OriginNumber: bigint;
  l1OriginHash: string;
}

/**
 * Authenticates the batch-selected SystemConfig V4 snapshot against the state
 * root of the exact finalized L1 origin header. RPC calls used to discover the
 * proof keys are hints only; Rust verifies every returned trie proof and the
 * complete activation schedule before any value crosses the consensus boundary.
 */
export class SystemConfigProofService {
  private readonly cache = new Map<string, AuthenticatedSystemConfigV4>();

  constructor(
    private readonly provider: JsonRpcProviderLike,
    private readonly native: NativeSystemConfigV4Proof,
    private readonly context: {
      l1ChainId: bigint;
      l2ChainId: bigint;
      systemConfig: string;
      settlementContract: string;
      expectedCodeHash?: string;
    },
  ) {
    requireAddress(context.systemConfig, 'systemConfig');
    requireAddress(context.settlementContract, 'settlementContract');
    if (context.l1ChainId <= 0n || context.l2ChainId <= 0n) {
      throw new Error('SystemConfig proof requires non-zero chain IDs');
    }
    if (context.expectedCodeHash) requireHash(context.expectedCodeHash, 'expectedCodeHash');
    if (typeof native.verifySystemConfigV4ProofJson !== 'function') {
      throw new Error('Native TeQoin core does not export verifySystemConfigV4ProofJson');
    }
  }

  async authenticate(request: SystemConfigProofRequest): Promise<AuthenticatedSystemConfigV4> {
    if (request.batchNumber <= 0n || request.l1OriginNumber <= 0n) {
      throw new Error('SystemConfig proof requires non-zero batch and L1 origin numbers');
    }
    const expectedOriginHash = requireHash(request.l1OriginHash, 'l1OriginHash');
    const cacheKey = `${request.batchNumber}:${request.l1OriginNumber}:${expectedOriginHash}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;

    const blockTag = toQuantity(request.l1OriginNumber);
    const before = await this.getBlock(blockTag);
    if (before.hash.toLowerCase() !== expectedOriginHash) {
      throw new Error('L1 origin hash differs from the canonical proof block');
    }
    const rawHeader = await this.getRawHeader(blockTag);
    if (ethers.keccak256(rawHeader).toLowerCase() !== expectedOriginHash) {
      throw new Error('Raw L1 header hash differs from the selected origin hash');
    }

    const activationCount = parseBoundedCount(
      await this.rpc('eth_getStorageAt', [this.context.systemConfig, toStorageKey(CONFIG_ACTIVATIONS_SLOT), blockTag]),
      'SystemConfig activation count',
      MAX_CONFIG_ACTIVATIONS,
    );
    if (activationCount === 0) throw new Error('SystemConfig has no V4 activation snapshot');

    const configVersion = await this.callUintHint(
      'configVersionForBatch',
      [request.batchNumber],
      blockTag,
    );
    if (configVersion <= 0n || configVersion > BigInt(activationCount)) {
      throw new Error('SystemConfig version hint is outside the proven activation range');
    }
    const configHash = await this.callHashHint('configHashAtVersion', [configVersion], blockTag);
    const storageKeys = systemConfigV4ProofStorageKeys(activationCount, configVersion);
    const accountProof = await this.rpc('eth_getProof', [
      this.context.systemConfig,
      storageKeys,
      blockTag,
    ]) as RpcAccountProof;
    validateRpcAccountProofShape(accountProof, this.context.systemConfig, storageKeys.length);

    const nativeRequest = {
      rawHeader,
      expectedHeaderHash: expectedOriginHash,
      l1ChainId: this.context.l1ChainId.toString(),
      l2ChainId: this.context.l2ChainId.toString(),
      systemConfig: this.context.systemConfig,
      settlementContract: this.context.settlementContract,
      batchNumber: request.batchNumber.toString(),
      expectedConfigVersion: configVersion.toString(),
      expectedConfigHash: configHash,
      ...(this.context.expectedCodeHash ? { expectedCodeHash: this.context.expectedCodeHash } : {}),
      accountProof,
    };
    const parsed = JSON.parse(
      this.native.verifySystemConfigV4ProofJson(JSON.stringify(nativeRequest)),
    ) as NativeProofResponse;
    const authenticated = parseNativeProofResponse(parsed);

    assertProofIdentity(authenticated, {
      batchNumber: request.batchNumber,
      originNumber: request.l1OriginNumber,
      originHash: expectedOriginHash,
      configVersion,
      configHash,
    });
    const after = await this.getBlock(blockTag);
    if (after.hash.toLowerCase() !== expectedOriginHash || after.stateRoot.toLowerCase() !== before.stateRoot.toLowerCase()) {
      throw new Error('L1 proof block changed while authenticating SystemConfig');
    }

    this.cache.set(cacheKey, authenticated);
    return authenticated;
  }

  clearCache(): void {
    this.cache.clear();
  }

  private async callUintHint(functionName: string, args: bigint[], blockTag: string): Promise<bigint> {
    const data = SYSTEM_CONFIG_HINTS.encodeFunctionData(functionName, args);
    const result = await this.rpc('eth_call', [{ to: this.context.systemConfig, data }, blockTag]);
    if (typeof result !== 'string') throw new Error(`${functionName} returned a non-hex hint`);
    const decoded = SYSTEM_CONFIG_HINTS.decodeFunctionResult(functionName, result);
    return BigInt(decoded[0]);
  }

  private async callHashHint(functionName: string, args: bigint[], blockTag: string): Promise<string> {
    const data = SYSTEM_CONFIG_HINTS.encodeFunctionData(functionName, args);
    const result = await this.rpc('eth_call', [{ to: this.context.systemConfig, data }, blockTag]);
    if (typeof result !== 'string') throw new Error(`${functionName} returned a non-hex hint`);
    const decoded = SYSTEM_CONFIG_HINTS.decodeFunctionResult(functionName, result);
    return requireHash(String(decoded[0]), functionName);
  }

  private async getRawHeader(blockTag: string): Promise<string> {
    let value: unknown;
    try {
      value = await this.rpc('debug_getRawHeader', [blockTag]);
    } catch (error) {
      throw new Error(
        `L1 RPC must expose debug_getRawHeader for proof-backed derivation: ${errorMessage(error)}`,
      );
    }
    if (typeof value !== 'string' || !ethers.isHexString(value) || ethers.dataLength(value) === 0) {
      throw new Error('debug_getRawHeader returned invalid header bytes');
    }
    return value.toLowerCase();
  }

  private async getBlock(blockTag: string): Promise<RpcBlock> {
    const block = await this.rpc('eth_getBlockByNumber', [blockTag, false]) as RpcBlock | null;
    if (!block || BigInt(block.number) !== BigInt(blockTag)) {
      throw new Error(`Missing canonical L1 proof block ${blockTag}`);
    }
    requireHash(block.hash, 'L1 block hash');
    requireHash(block.stateRoot, 'L1 block stateRoot');
    return block;
  }

  private async rpc(method: string, params: unknown[]): Promise<unknown> {
    return this.provider.send(method, params);
  }
}

export function systemConfigV4ProofStorageKeys(
  activationCount: number,
  configVersion: bigint,
): string[] {
  if (!Number.isSafeInteger(activationCount) || activationCount < 1 || activationCount > MAX_CONFIG_ACTIVATIONS) {
    throw new Error('SystemConfig activation count is outside the proof parser bound');
  }
  if (configVersion <= 0n || configVersion > BigInt(activationCount)) {
    throw new Error('SystemConfig proof version is outside the activation range');
  }
  const keys = [toStorageKey(CONFIG_ACTIVATIONS_SLOT)];
  const activationBase = BigInt(ethers.keccak256(toStorageKey(CONFIG_ACTIVATIONS_SLOT)));
  for (let index = 0; index < activationCount; index += 1) {
    const slot = activationBase + BigInt(index * 2);
    keys.push(toStorageKey(slot), toStorageKey(slot + 1n));
  }
  const snapshotBase = BigInt(ethers.keccak256(ethers.concat([
    toStorageKey(configVersion),
    toStorageKey(CONFIG_SNAPSHOTS_SLOT),
  ])));
  for (let index = 0; index < SNAPSHOT_STORAGE_SLOTS; index += 1) {
    keys.push(toStorageKey(snapshotBase + BigInt(index)));
  }
  return keys;
}

export function deriveDeterministicTimestamp(input: {
  parentTimestamp: bigint;
  originTimestamp: bigint;
  blockTimeSeconds: bigint;
  maxSequencerDriftSeconds: bigint;
}): bigint {
  const { parentTimestamp, originTimestamp, blockTimeSeconds, maxSequencerDriftSeconds } = input;
  if (parentTimestamp < 0n || originTimestamp < 0n || blockTimeSeconds <= 0n || maxSequencerDriftSeconds <= 0n) {
    throw new Error('Invalid deterministic timestamp inputs');
  }
  const cadence = checkedAdd(parentTimestamp, blockTimeSeconds, 'L2 timestamp cadence');
  const timestamp = cadence > originTimestamp ? cadence : originTimestamp;
  const driftEnd = checkedAdd(originTimestamp, maxSequencerDriftSeconds, 'L1-origin drift');
  if (timestamp <= parentTimestamp) throw new Error('Derived timestamp does not advance its parent');
  if (timestamp > driftEnd) throw new Error('Derived timestamp exceeds authenticated L1-origin drift');
  return timestamp;
}

function parseNativeProofResponse(value: NativeProofResponse): AuthenticatedSystemConfigV4 {
  if (value?.schema !== 'teqoin-authenticated-system-config-v4-v1') {
    throw new Error(`Unsupported authenticated SystemConfig response schema: ${value?.schema}`);
  }
  const h = value.l1Header;
  const e = value.engineConfig;
  const d = value.derivationConfig;
  if (!h || !e || !d) throw new Error('Incomplete authenticated SystemConfig response');
  const originMaxTransactions = toSafeInteger(
    requiredString(d.originMaxTransactionsPerBlock, 'originMaxTransactionsPerBlock'),
    'originMaxTransactionsPerBlock',
  );
  const parsed: AuthenticatedSystemConfigV4 = {
    schema: 'teqoin-authenticated-system-config-v4-v1',
    l1Header: {
      number: toBigInt(h.number, 'l1Header.number'),
      hash: requireHash(h.hash, 'l1Header.hash'),
      stateRoot: requireHash(h.stateRoot, 'l1Header.stateRoot'),
      timestamp: toBigInt(h.timestamp, 'l1Header.timestamp'),
      gasLimit: toBigInt(h.gasLimit, 'l1Header.gasLimit'),
      prevRandao: requireHash(h.prevRandao, 'l1Header.prevRandao'),
      parentBeaconBlockRoot: requireHash(
        h.parentBeaconBlockRoot,
        'l1Header.parentBeaconBlockRoot',
      ),
    },
    engineConfig: {
      batchNumber: toBigInt(e.batchNumber, 'engineConfig.batchNumber'),
      configVersion: toBigInt(e.configVersion, 'engineConfig.configVersion'),
      configHash: requireHash(e.configHash, 'engineConfig.configHash'),
      l2BlockGasLimit: toBigInt(e.l2BlockGasLimit, 'engineConfig.l2BlockGasLimit'),
      l2BlockTimeSeconds: toBigInt(e.l2BlockTimeSeconds, 'engineConfig.l2BlockTimeSeconds'),
      maxSequencerDriftSeconds: toBigInt(
        e.maxSequencerDriftSeconds,
        'engineConfig.maxSequencerDriftSeconds',
      ),
      maxL1OriginLagBlocks: toBigInt(
        e.maxL1OriginLagBlocks,
        'engineConfig.maxL1OriginLagBlocks',
      ),
    },
    derivationConfig: {
      activationBatch: toBigInt(d.activationBatch, 'derivationConfig.activationBatch'),
      blocksPerBatch: toBigInt(d.blocksPerBatch, 'derivationConfig.blocksPerBatch'),
      originMaxTransactionsPerBlock: originMaxTransactions,
      originMaxGasPerBlock: toBigInt(d.originMaxGasPerBlock, 'originMaxGasPerBlock'),
      maxForcedCallGas: toBigInt(d.maxForcedCallGas, 'maxForcedCallGas'),
      batchCodecVersion: toBigInt(d.batchCodecVersion, 'batchCodecVersion'),
      batchCompressionVersion: toBigInt(d.batchCompressionVersion, 'batchCompressionVersion'),
      challengePeriod: toBigInt(d.challengePeriod, 'challengePeriod'),
      forcedInclusionWindow: toBigInt(d.forcedInclusionWindow, 'forcedInclusionWindow'),
      forcedInclusionFee: toBigInt(d.forcedInclusionFee, 'forcedInclusionFee'),
      proposerBond: toBigInt(d.proposerBond, 'proposerBond'),
      l1BaseFeeScalar: toBigInt(d.l1BaseFeeScalar, 'l1BaseFeeScalar'),
      blobBaseFeeScalar: toBigInt(d.blobBaseFeeScalar, 'blobBaseFeeScalar'),
      guardian: requireAddress(d.guardian, 'guardian'),
      daPolicyCount: toBigInt(d.daPolicyCount, 'daPolicyCount'),
      daPolicyHistoryHash: requireHash(d.daPolicyHistoryHash, 'daPolicyHistoryHash'),
    },
  };
  validateAuthenticatedConfig(parsed);
  return parsed;
}

function validateAuthenticatedConfig(value: AuthenticatedSystemConfigV4): void {
  const e = value.engineConfig;
  const d = value.derivationConfig;
  if (e.batchNumber <= 0n || e.configVersion <= 0n || d.activationBatch <= 0n) {
    throw new Error('Authenticated SystemConfig has zero identity fields');
  }
  if (d.originMaxTransactionsPerBlock < 2 || d.originMaxTransactionsPerBlock > 256) {
    throw new Error('Authenticated origin transaction limit is outside protocol bounds');
  }
  if (
    d.maxForcedCallGas < 21_000n
    || d.maxForcedCallGas > 5_000_000n
    || d.originMaxGasPerBlock < 2n * d.maxForcedCallGas
    || d.originMaxGasPerBlock > e.l2BlockGasLimit
    || e.l2BlockGasLimit > 100_000_000n
  ) throw new Error('Authenticated origin/block gas limits violate joint bounds');
  if (
    e.l2BlockTimeSeconds < 1n
    || e.l2BlockTimeSeconds > 30n
    || e.maxSequencerDriftSeconds <= 0n
    || e.maxSequencerDriftSeconds > 3_600n
    || e.l2BlockTimeSeconds * d.blocksPerBatch > e.maxSequencerDriftSeconds
    || e.maxL1OriginLagBlocks < 128n
    || e.maxL1OriginLagBlocks > 255n
  ) throw new Error('Authenticated cadence/drift/lag fields violate joint bounds');
}

function assertProofIdentity(
  value: AuthenticatedSystemConfigV4,
  expected: {
    batchNumber: bigint;
    originNumber: bigint;
    originHash: string;
    configVersion: bigint;
    configHash: string;
  },
): void {
  if (
    value.l1Header.number !== expected.originNumber
    || value.l1Header.hash !== expected.originHash
    || value.engineConfig.batchNumber !== expected.batchNumber
    || value.engineConfig.configVersion !== expected.configVersion
    || value.engineConfig.configHash !== expected.configHash
  ) throw new Error('Authenticated SystemConfig response identity mismatch');
}

function validateRpcAccountProofShape(
  proof: RpcAccountProof,
  expectedAddress: string,
  expectedStorageProofs: number,
): void {
  if (
    !proof
    || proof.address?.toLowerCase() !== expectedAddress.toLowerCase()
    || !Array.isArray(proof.accountProof)
    || proof.accountProof.length === 0
    || !Array.isArray(proof.storageProof)
    || proof.storageProof.length !== expectedStorageProofs
  ) throw new Error('eth_getProof returned an incomplete or mismatched SystemConfig proof');
}

function parseBoundedCount(value: unknown, field: string, maximum: number): number {
  if (typeof value !== 'string') throw new Error(`${field} is not an RPC quantity`);
  const parsed = BigInt(value);
  if (parsed < 0n || parsed > BigInt(maximum)) throw new Error(`${field} exceeds the proof parser bound`);
  return Number(parsed);
}

function toStorageKey(value: bigint): string {
  if (value < 0n || value >= 1n << 256n) throw new Error('Storage key exceeds uint256');
  return ethers.zeroPadValue(ethers.toBeHex(value), 32).toLowerCase();
}

function toQuantity(value: bigint): string {
  if (value < 0n) throw new Error('Negative RPC quantity');
  return ethers.toBeHex(value);
}

function toBigInt(value: unknown, field: string): bigint {
  const string = requiredString(value, field);
  if (!/^(?:0|[1-9][0-9]*)$/.test(string)) throw new Error(`${field} is not canonical decimal`);
  return BigInt(string);
}

function toSafeInteger(value: string, field: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`${field} exceeds a safe integer`);
  return parsed;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${field} is missing`);
  return value;
}

function checkedAdd(left: bigint, right: bigint, field: string): bigint {
  const value = left + right;
  if (value >= 1n << 64n) throw new Error(`${field} exceeds uint64`);
  return value;
}

function requireHash(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ethers.isHexString(value, 32) || value === ethers.ZeroHash) {
    throw new Error(`${field} must be non-zero bytes32`);
  }
  return value.toLowerCase();
}

function requireAddress(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ethers.isAddress(value) || value === ethers.ZeroAddress) {
    throw new Error(`${field} must be a non-zero address`);
  }
  return ethers.getAddress(value).toLowerCase();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
