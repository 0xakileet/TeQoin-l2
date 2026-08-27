import { ethers } from 'ethers';

export interface JsonRpcBoundary {
  send(method: string, params: unknown[]): Promise<unknown>;
}

interface RpcExecutionBlock {
  number: string;
  hash: string;
  parentHash: string;
  stateRoot: string;
  timestamp: string;
}

export interface AuthenticatedFinalizedExecutionBlock extends RpcExecutionBlock {
  checkpoint: string;
  clientVersion: string;
}

/**
 * Consumes finalized execution headers from a locally operated Helios light
 * client. Helios verifies the Beacon sync-committee signatures, finality
 * branch, and execution-payload branch; this boundary then cross-checks the
 * authenticated payload against the ordinary execution RPC used for data.
 */
export class HeliosFinalityService {
  private initialized = false;
  private lastFinalized: { number: bigint; hash: string } | null = null;

  constructor(
    private readonly helios: JsonRpcBoundary,
    private readonly execution: JsonRpcBoundary,
    private readonly expectedChainId: bigint,
    private readonly maxAgeSeconds: number,
    private readonly nowSeconds: () => number = () => Math.floor(Date.now() / 1000),
  ) {
    if (expectedChainId <= 0n) throw new Error('Expected L1 chain ID must be positive');
    if (!Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds < 64 || maxAgeSeconds > 86_400) {
      throw new Error('Helios finalized-header max age must be between 64 and 86400 seconds');
    }
  }

  async initialize(): Promise<void> {
    await this.assertHeliosIdentity();
    this.initialized = true;
  }

  async getFinalizedBlock(): Promise<AuthenticatedFinalizedExecutionBlock> {
    if (!this.initialized) throw new Error('Helios finality boundary is not initialized');

    const [identity, blockValue] = await Promise.all([
      this.assertHeliosIdentity(),
      this.helios.send('eth_getBlockByNumber', ['finalized', false]),
    ]);
    const block = requireExecutionBlock(blockValue, 'helios.finalized');
    const number = parseQuantity(block.number, 'helios.finalized.number');
    const timestamp = parseQuantity(block.timestamp, 'helios.finalized.timestamp');
    const now = BigInt(this.nowSeconds());
    if (timestamp > now + 15n) throw new Error('Helios finalized execution timestamp is in the future');
    if (now - timestamp > BigInt(this.maxAgeSeconds)) {
      throw new Error('Helios finalized execution header is stale');
    }

    if (this.lastFinalized) {
      if (number < this.lastFinalized.number) {
        throw new Error('Helios finalized execution height moved backward');
      }
      if (number === this.lastFinalized.number && block.hash.toLowerCase() !== this.lastFinalized.hash) {
        throw new Error('Helios finalized execution hash changed at an existing height');
      }
    }

    const [byHashValue, byNumberValue] = await Promise.all([
      this.execution.send('eth_getBlockByHash', [block.hash, false]),
      this.execution.send('eth_getBlockByNumber', [block.number, false]),
    ]);
    const byHash = requireExecutionBlock(byHashValue, 'execution.byHash');
    const byNumber = requireExecutionBlock(byNumberValue, 'execution.byNumber');
    assertSameExecutionHeader(block, byHash, 'execution block-by-hash');
    assertSameExecutionHeader(block, byNumber, 'execution block-by-number');

    this.lastFinalized = { number, hash: block.hash.toLowerCase() };
    return {
      ...block,
      number: block.number.toLowerCase(),
      hash: block.hash.toLowerCase(),
      parentHash: block.parentHash.toLowerCase(),
      stateRoot: block.stateRoot.toLowerCase(),
      timestamp: block.timestamp.toLowerCase(),
      checkpoint: identity.checkpoint,
      clientVersion: identity.clientVersion,
    };
  }

  private async assertHeliosIdentity(): Promise<{ checkpoint: string; clientVersion: string }> {
    const [chainIdValue, clientVersionValue, checkpointValue, syncingValue] = await Promise.all([
      this.helios.send('eth_chainId', []),
      this.helios.send('web3_clientVersion', []),
      this.helios.send('helios_getCurrentCheckpoint', []),
      this.helios.send('eth_syncing', []),
    ]);
    if (parseQuantity(chainIdValue, 'helios.chainId') !== this.expectedChainId) {
      throw new Error('Helios finality boundary is connected to the wrong chain');
    }
    if (typeof clientVersionValue !== 'string' || !/^helios-[0-9]+\.[0-9]+\.[0-9]+(?:[-+].*)?$/i.test(clientVersionValue)) {
      throw new Error('Finality boundary does not identify as a versioned Helios client');
    }
    if (!ethers.isHexString(checkpointValue, 32) || checkpointValue === ethers.ZeroHash) {
      throw new Error('Helios has no non-zero verified checkpoint');
    }
    if (syncingValue !== false) throw new Error('Helios finality boundary is still syncing');
    return {
      checkpoint: checkpointValue.toLowerCase(),
      clientVersion: clientVersionValue,
    };
  }
}

function requireExecutionBlock(value: unknown, field: string): RpcExecutionBlock {
  if (!value || typeof value !== 'object') throw new Error(`${field} is missing`);
  const block = value as Partial<RpcExecutionBlock>;
  parseQuantity(block.number, `${field}.number`);
  parseQuantity(block.timestamp, `${field}.timestamp`);
  return {
    number: block.number!,
    hash: requireHash(block.hash, `${field}.hash`),
    parentHash: requireHash(block.parentHash, `${field}.parentHash`),
    stateRoot: requireHash(block.stateRoot, `${field}.stateRoot`),
    timestamp: block.timestamp!,
  };
}

function assertSameExecutionHeader(
  authenticated: RpcExecutionBlock,
  candidate: RpcExecutionBlock,
  source: string,
): void {
  const fields: Array<keyof RpcExecutionBlock> = [
    'number',
    'hash',
    'parentHash',
    'stateRoot',
    'timestamp',
  ];
  for (const field of fields) {
    if (canonicalRpcValue(authenticated[field]) !== canonicalRpcValue(candidate[field])) {
      throw new Error(`${source} disagrees with authenticated finality at ${field}`);
    }
  }
}

function canonicalRpcValue(value: string): string {
  if (/^0x[0-9a-f]+$/i.test(value)) {
    return `0x${BigInt(value).toString(16)}`;
  }
  return value.toLowerCase();
}

function parseQuantity(value: unknown, field: string): bigint {
  if (typeof value !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(value)) {
    throw new Error(`${field} must be a canonical JSON-RPC quantity`);
  }
  return BigInt(value);
}

function requireHash(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ethers.isHexString(value, 32)) {
    throw new Error(`${field} must be bytes32`);
  }
  return value.toLowerCase();
}
