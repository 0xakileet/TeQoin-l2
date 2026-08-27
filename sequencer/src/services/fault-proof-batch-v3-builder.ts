import { ethers } from 'ethers';

const L1_ORIGIN_TRANSACTION_TYPE = 0x7e;
const WITHDRAWAL_FORMAT_VERSION = 3n;
const WITHDRAWAL_MESSAGE_DOMAIN_V3 = ethers.id('TEQOIN_WITHDRAWAL_MESSAGE_V3');
const WITHDRAWAL_EVENT = new ethers.Interface([
  'event WithdrawalMessagePassed(bytes32 indexed withdrawalId,uint256 indexed nonce,address indexed from,address to,address l1Token,uint256 amount,uint16 formatVersion)',
]);
const WITHDRAWAL_EVENT_TOPIC = WITHDRAWAL_EVENT.getEvent('WithdrawalMessagePassed')!.topicHash;

export interface JsonRpcProviderLike {
  send(method: string, params: unknown[]): Promise<unknown>;
}

export interface NativeFaultProofBatchV3Summary {
  codecVersion: number;
  derivationVersion: number;
  batchNumber: string;
  l2StartBlock: string;
  l2EndBlock: string;
  l1OriginNumber: string;
  configVersion: string;
  forcedQueueStart: string;
  forcedQueueEnd: string;
  blockCount: number;
  transactionCount: number;
  withdrawalCount: number;
  forcedTransactionCount: number;
  transactionsRoot: string;
  withdrawalsRoot: string;
  forcedTransactionsRoot: string;
  terminalBlockHash: string;
  terminalPostStateRoot: string;
  hash: string;
  size: number;
}

export interface NativeFaultProofCodecV3 {
  assessFaultProofBatchV3CapacityJson(batchJson: string): {
    fits: boolean;
    violation?: string | null;
    blockCount: number;
    transactionCount: number;
    depositCount: number;
    forcedCallCount: number;
    withdrawalCount: number;
    uncompressedSize?: number | null;
  };
  encodeFaultProofBatchV3Json(batchJson: string): {
    data: Buffer;
    summary: NativeFaultProofBatchV3Summary;
  };
  decodeFaultProofBatchV3Summary(data: Buffer): NativeFaultProofBatchV3Summary;
  validateFaultProofBatchV3(data: Buffer): { valid: boolean; errors: string[] };
}

export interface L1SourcePositionInput {
  blockNumber: bigint;
  transactionIndex: number;
  logIndex: number;
  blockHash: string;
  transactionHash: string;
}

export interface DepositMessageV1Input {
  sourceChainId: bigint;
  destinationChainId: bigint;
  l1Bridge: string;
  l2Bridge: string;
  nonce: bigint;
  l1Token: string;
  l2Token: string;
  from: string;
  to: string;
  amount: bigint;
}

export interface DepositRecordV1Input {
  l2TransactionIndex: number;
  gasLimit: bigint;
  source: L1SourcePositionInput;
  message: DepositMessageV1Input;
  depositId: string;
  sourceHash: string;
}

export interface ForcedCallRecordV1Input {
  l2TransactionIndex: number;
  source: L1SourcePositionInput;
  queueIndex: bigint;
  enqueuer: string;
  target: string;
  gasLimit: bigint;
  data: string;
  callHash: string;
  sourceHash: string;
  result: {
    success: boolean;
    gasUsed: bigint;
    returnDataHash: string;
  };
}

export interface BlockDerivationMetadataV1 {
  l1OriginNumber: bigint;
  l1OriginHash: string;
  deposits: DepositRecordV1Input[];
  forcedCalls: ForcedCallRecordV1Input[];
}

export interface FaultProofBatchV3BuildContext {
  l2ChainId: bigint;
  l1ChainId: bigint;
  settlementContract: string;
  l2Bridge: string;
  l2MessagePasser: string;
  batchNumber: bigint;
  l2StartBlock: bigint;
  l2EndBlock: bigint;
  configVersion: bigint;
  configHash: string;
  forcedQueueStart: bigint;
  blockMetadata: ReadonlyMap<bigint, BlockDerivationMetadataV1>;
  /** Exact non-canonical Engine previews, keyed by their tentative block number. */
  blockOverrides?: ReadonlyMap<bigint, FaultProofBlockDataV3>;
}

export interface FaultProofBatchV3Artifact {
  data: Buffer;
  summary: NativeFaultProofBatchV3Summary;
  canonicalJson: string;
  rawTransactionBytes: number;
  receiptCount: number;
  agreedPreStateRoot: string;
  blockStateRoots: string[];
}

export interface RpcBlockV3 {
  number: string;
  hash: string;
  parentHash: string;
  stateRoot: string;
  transactionsRoot: string;
  receiptsRoot: string;
  logsBloom: string;
  miner: string;
  gasLimit: string;
  gasUsed: string;
  timestamp: string;
  baseFeePerGas: string;
  mixHash?: string;
  prevRandao?: string;
  extraData: string;
  parentBeaconBlockRoot?: string | null;
  transactions: string[];
}

export interface RpcLogV3 {
  address: string;
  topics: string[];
  data: string;
  logIndex: string;
  transactionIndex: string;
  transactionHash: string;
  blockHash: string;
  blockNumber: string;
  removed?: boolean;
}

export interface RpcReceiptV3 {
  transactionHash: string;
  transactionIndex: string;
  blockHash: string;
  blockNumber: string;
  logs: RpcLogV3[];
}

export interface FaultProofBlockDataV3 {
  rpcBlock: RpcBlockV3;
  rawTransactions: string[];
  receipts: RpcReceiptV3[];
}

export class FaultProofBatchCapacityError extends Error {
  constructor(
    readonly violation: string,
    readonly counts: {
      blockCount: number;
      transactionCount: number;
      depositCount: number;
      forcedCallCount: number;
      withdrawalCount: number;
      uncompressedSize: number | null;
    },
  ) {
    super(`Codec V3 aggregate capacity exceeded: ${violation}`);
    this.name = 'FaultProofBatchCapacityError';
  }
}

/**
 * Builds the post-fork Codec V3 artifact from canonical RPC block data.
 *
 * This class is deliberately separate from the live legacy submitter. The
 * hard-fork coordinator must explicitly provide L1-origin metadata for every
 * block; missing data is fatal rather than silently reconstructed from a DB.
 */
export class FaultProofBatchV3Builder {
  constructor(
    private readonly provider: JsonRpcProviderLike,
    private readonly native: NativeFaultProofCodecV3,
    private readonly blockFetchConcurrency = 4,
    private readonly rawTxFetchConcurrency = 100,
  ) {}

  async build(context: FaultProofBatchV3BuildContext): Promise<FaultProofBatchV3Artifact> {
    this.validateContext(context);

    const parentNumber = context.l2StartBlock - 1n;
    const parent = await this.fetchBlock(parentNumber);
    const blockNumbers = inclusiveRange(context.l2StartBlock, context.l2EndBlock);
    const blocks = await mapWithConcurrency(
      blockNumbers,
      this.blockFetchConcurrency,
      async (blockNumber) => {
        const override = context.blockOverrides?.get(blockNumber);
        if (override) {
          this.validateBlockData(blockNumber, override);
          return override;
        }
        return this.fetchCanonicalBlock(blockNumber);
      },
    );

    let globalTransactionOffset = 0;
    let receiptCount = 0;
    let rawTransactionBytes = 0;
    let expectedForcedQueue = context.forcedQueueStart;
    const encodedBlocks: Record<string, unknown>[] = [];

    for (let blockPosition = 0; blockPosition < blocks.length; blockPosition += 1) {
      const canonical = blocks[blockPosition];
      const blockNumber = parseQuantity(canonical.rpcBlock.number, 'block.number');
      const metadata = context.blockMetadata.get(blockNumber);
      if (!metadata) {
        throw new Error(`Missing deterministic L1-origin metadata for L2 block ${blockNumber}`);
      }
      if (blockPosition > 0 && metadata.forcedCalls.length !== 0) {
        throw new Error(`Forced calls may only be included in the first block of a V3 batch`);
      }

      const records = this.classifyTransactions(
        canonical.rawTransactions,
        metadata,
        globalTransactionOffset,
        expectedForcedQueue,
      );
      expectedForcedQueue += BigInt(metadata.forcedCalls.length);
      const withdrawals = this.extractWithdrawals(
        canonical.receipts,
        context,
        globalTransactionOffset,
      );

      rawTransactionBytes += canonical.rawTransactions.reduce(
        (sum, transaction) => sum + ethers.getBytes(transaction).length,
        0,
      );
      receiptCount += canonical.receipts.length;

      encodedBlocks.push({
        number: blockNumber.toString(),
        parentHash: requireHash(canonical.rpcBlock.parentHash, 'block.parentHash'),
        claimedBlockHash: requireHash(canonical.rpcBlock.hash, 'block.hash'),
        l1OriginNumber: metadata.l1OriginNumber.toString(),
        l1OriginHash: requireHash(metadata.l1OriginHash, 'block.l1OriginHash'),
        timestamp: parseQuantity(canonical.rpcBlock.timestamp, 'block.timestamp').toString(),
        coinbase: requireAddress(canonical.rpcBlock.miner, 'block.miner'),
        gasLimit: parseQuantity(canonical.rpcBlock.gasLimit, 'block.gasLimit').toString(),
        claimedGasUsed: parseQuantity(canonical.rpcBlock.gasUsed, 'block.gasUsed').toString(),
        baseFeePerGas: parseQuantity(canonical.rpcBlock.baseFeePerGas, 'block.baseFeePerGas').toString(),
        prevRandao: requireHash(
          canonical.rpcBlock.prevRandao || canonical.rpcBlock.mixHash,
          'block.prevRandao',
        ),
        extraData: requireHexBytes(canonical.rpcBlock.extraData, 'block.extraData'),
        parentBeaconBlockRoot: canonical.rpcBlock.parentBeaconBlockRoot
          ? requireBytes32(canonical.rpcBlock.parentBeaconBlockRoot, 'block.parentBeaconBlockRoot')
          : null,
        claimedTransactionsRoot: requireHash(
          canonical.rpcBlock.transactionsRoot,
          'block.transactionsRoot',
        ),
        claimedReceiptsRoot: requireHash(canonical.rpcBlock.receiptsRoot, 'block.receiptsRoot'),
        claimedLogsBloomHash: ethers.keccak256(
          requireHexBytes(canonical.rpcBlock.logsBloom, 'block.logsBloom', 256),
        ),
        claimedPostStateRoot: requireHash(canonical.rpcBlock.stateRoot, 'block.stateRoot'),
        transactions: records.transactions,
        deposits: records.deposits,
        forcedCalls: records.forcedCalls,
        withdrawals,
      });

      globalTransactionOffset += canonical.rawTransactions.length;
    }

    const terminal = blocks[blocks.length - 1];
    const terminalMetadata = context.blockMetadata.get(context.l2EndBlock)!;
    const batchJson = {
      l2ChainId: context.l2ChainId.toString(),
      l1ChainId: context.l1ChainId.toString(),
      settlementContract: requireAddress(context.settlementContract, 'settlementContract'),
      batchNumber: context.batchNumber.toString(),
      l2StartBlock: context.l2StartBlock.toString(),
      l2EndBlock: context.l2EndBlock.toString(),
      l1OriginNumber: terminalMetadata.l1OriginNumber.toString(),
      l1OriginHash: requireHash(terminalMetadata.l1OriginHash, 'l1OriginHash'),
      configVersion: context.configVersion.toString(),
      configHash: requireHash(context.configHash, 'configHash'),
      forcedQueueStart: context.forcedQueueStart.toString(),
      forcedQueueEnd: expectedForcedQueue.toString(),
      agreedParentBlockHash: requireHash(parent.hash, 'agreedParentBlockHash'),
      agreedPreStateRoot: requireHash(parent.stateRoot, 'agreedPreStateRoot'),
      claimedPostStateRoot: requireHash(terminal.rpcBlock.stateRoot, 'claimedPostStateRoot'),
      blocks: encodedBlocks,
    };
    const canonicalJson = JSON.stringify(batchJson);
    const capacity = this.native.assessFaultProofBatchV3CapacityJson(canonicalJson);
    if (!capacity.fits) {
      throw new FaultProofBatchCapacityError(capacity.violation || 'UNKNOWN', {
        blockCount: capacity.blockCount,
        transactionCount: capacity.transactionCount,
        depositCount: capacity.depositCount,
        forcedCallCount: capacity.forcedCallCount,
        withdrawalCount: capacity.withdrawalCount,
        uncompressedSize: capacity.uncompressedSize ?? null,
      });
    }
    const encoded = this.native.encodeFaultProofBatchV3Json(canonicalJson);
    if (capacity.uncompressedSize !== encoded.data.length) {
      throw new Error(
        `Rust Codec V3 capacity/encoding size mismatch: assessed=${capacity.uncompressedSize} encoded=${encoded.data.length}`,
      );
    }
    const validation = this.native.validateFaultProofBatchV3(encoded.data);
    if (!validation.valid) {
      throw new Error(`Rust rejected canonical Codec V3 artifact: ${validation.errors.join('; ')}`);
    }
    const decoded = this.native.decodeFaultProofBatchV3Summary(encoded.data);
    if (JSON.stringify(decoded) !== JSON.stringify(encoded.summary)) {
      throw new Error('Codec V3 encode/decode summary mismatch');
    }
    if (decoded.terminalBlockHash.toLowerCase() !== terminal.rpcBlock.hash.toLowerCase()) {
      throw new Error('Codec V3 terminal block hash does not match canonical L2 block');
    }
    if (decoded.terminalPostStateRoot.toLowerCase() !== terminal.rpcBlock.stateRoot.toLowerCase()) {
      throw new Error('Codec V3 terminal state root does not match canonical L2 block');
    }

    return {
      data: encoded.data,
      summary: encoded.summary,
      canonicalJson,
      rawTransactionBytes,
      receiptCount,
      agreedPreStateRoot: requireHash(parent.stateRoot, 'agreedPreStateRoot'),
      blockStateRoots: blocks.map((block) =>
        requireHash(block.rpcBlock.stateRoot, 'block.stateRoot')),
    };
  }

  private validateContext(context: FaultProofBatchV3BuildContext): void {
    if (context.l2StartBlock <= 0n || context.l2EndBlock < context.l2StartBlock) {
      throw new Error('Invalid Codec V3 L2 block range');
    }
    if (context.batchNumber <= 0n || context.l1ChainId <= 0n || context.l2ChainId <= 0n) {
      throw new Error('Codec V3 requires non-zero batch and chain IDs');
    }
    if (context.configVersion <= 0n) {
      throw new Error('Codec V3 requires a non-zero config version');
    }
    requireAddress(context.settlementContract, 'settlementContract');
    requireAddress(context.l2Bridge, 'l2Bridge');
    requireAddress(context.l2MessagePasser, 'l2MessagePasser');
    requireHash(context.configHash, 'configHash');
  }

  private async fetchCanonicalBlock(blockNumber: bigint): Promise<FaultProofBlockDataV3> {
    const block = await this.fetchBlock(blockNumber);
    const rawTransactions = await mapWithConcurrency(
      block.transactions,
      this.rawTxFetchConcurrency,
      async (transactionHash) => {
        const raw = await this.provider.send('eth_getRawTransactionByHash', [transactionHash]);
        if (typeof raw !== 'string') {
          throw new Error(`Missing raw EIP-2718 bytes for transaction ${transactionHash}`);
        }
        const canonicalRaw = requireHexBytes(raw, `raw transaction ${transactionHash}`);
        const bytes = ethers.getBytes(canonicalRaw);
        const actualHash = ethers.keccak256(bytes);
        if (actualHash.toLowerCase() !== transactionHash.toLowerCase()) {
          throw new Error(
            `Raw transaction hash mismatch expected=${transactionHash} actual=${actualHash}`,
          );
        }
        if (bytes[0] !== L1_ORIGIN_TRANSACTION_TYPE) {
          const parsed = ethers.Transaction.from(raw);
          if (!parsed.signature || !parsed.hash) {
            throw new Error(`Unsigned user transaction in canonical block: ${transactionHash}`);
          }
          if (parsed.hash.toLowerCase() !== transactionHash.toLowerCase()) {
            throw new Error(`Parsed EIP-2718 transaction hash mismatch: ${transactionHash}`);
          }
          if (parsed.serialized.toLowerCase() !== raw.toLowerCase()) {
            throw new Error(`Non-canonical EIP-2718 transaction encoding: ${transactionHash}`);
          }
        }
        return canonicalRaw;
      },
    );

    const receiptResponse = await this.provider.send('eth_getBlockReceipts', [toQuantity(blockNumber)]);
    if (!Array.isArray(receiptResponse)) {
      throw new Error(`eth_getBlockReceipts is required for Codec V3 block ${blockNumber}`);
    }
    const receipts = receiptResponse as RpcReceiptV3[];
    if (receipts.length !== block.transactions.length) {
      throw new Error(
        `Receipt count mismatch for block ${blockNumber}: txs=${block.transactions.length} receipts=${receipts.length}`,
      );
    }
    const result = { rpcBlock: block, rawTransactions, receipts };
    this.validateBlockData(blockNumber, result);
    return result;
  }

  private validateBlockData(blockNumber: bigint, data: FaultProofBlockDataV3): void {
    const { rpcBlock: block, rawTransactions, receipts } = data;
    if (parseQuantity(block.number, 'block.number') !== blockNumber) {
      throw new Error(`Block override has the wrong L2 number for ${blockNumber}`);
    }
    requireHash(block.hash, 'block.hash');
    requireHash(block.stateRoot, 'block.stateRoot');
    if (!Array.isArray(block.transactions) || block.transactions.length !== rawTransactions.length) {
      throw new Error(`Raw transaction count mismatch for block ${blockNumber}`);
    }
    rawTransactions.forEach((raw, index) => {
      const canonical = requireHexBytes(raw, `raw transaction ${index}`);
      const actualHash = ethers.keccak256(canonical);
      if (actualHash.toLowerCase() !== block.transactions[index]?.toLowerCase()) {
        throw new Error(`Raw transaction hash mismatch for block ${blockNumber} index ${index}`);
      }
      const bytes = ethers.getBytes(canonical);
      if (bytes[0] !== L1_ORIGIN_TRANSACTION_TYPE) {
        const parsed = ethers.Transaction.from(canonical);
        if (!parsed.signature || parsed.hash?.toLowerCase() !== actualHash.toLowerCase()) {
          throw new Error(`Invalid signed user transaction at block ${blockNumber} index ${index}`);
        }
        if (parsed.serialized.toLowerCase() !== canonical.toLowerCase()) {
          throw new Error(`Non-canonical user transaction at block ${blockNumber} index ${index}`);
        }
      }
    });
    if (receipts.length !== block.transactions.length) {
      throw new Error(
        `Receipt count mismatch for block ${blockNumber}: txs=${block.transactions.length} receipts=${receipts.length}`,
      );
    }
    receipts.forEach((receipt, index) => {
      const expectedHash = block.transactions[index];
      if (
        receipt.transactionHash?.toLowerCase() !== expectedHash.toLowerCase()
        || receipt.blockHash?.toLowerCase() !== block.hash.toLowerCase()
        || parseQuantity(receipt.blockNumber, 'receipt.blockNumber') !== blockNumber
        || parseQuantity(receipt.transactionIndex, 'receipt.transactionIndex') !== BigInt(index)
      ) {
        throw new Error(`Non-canonical receipt ordering or block binding at block ${blockNumber} index ${index}`);
      }
    });
  }

  private async fetchBlock(blockNumber: bigint): Promise<RpcBlockV3> {
    const response = await this.provider.send('eth_getBlockByNumber', [toQuantity(blockNumber), false]);
    if (!response || typeof response !== 'object') {
      throw new Error(`Missing canonical L2 block ${blockNumber}`);
    }
    const block = response as RpcBlockV3;
    if (parseQuantity(block.number, 'block.number') !== blockNumber) {
      throw new Error(`RPC returned the wrong L2 block for ${blockNumber}`);
    }
    if (!Array.isArray(block.transactions)) {
      throw new Error(`L2 block ${blockNumber} did not return transaction hashes`);
    }
    requireHash(block.hash, 'block.hash');
    requireHash(block.stateRoot, 'block.stateRoot');
    return block;
  }

  private classifyTransactions(
    rawTransactions: string[],
    metadata: BlockDerivationMetadataV1,
    globalOffset: number,
    expectedForcedQueue: bigint,
  ): {
    transactions: Array<{ kind: 'user' | 'deposit' | 'forced'; encoded: string }>;
    deposits: Record<string, unknown>[];
    forcedCalls: Record<string, unknown>[];
  } {
    const depositsByIndex = uniqueRecordMap(metadata.deposits, 'deposit');
    const forcedByIndex = uniqueRecordMap(metadata.forcedCalls, 'forced call');
    for (const index of depositsByIndex.keys()) {
      if (forcedByIndex.has(index)) throw new Error(`L2 transaction index ${index} is both deposit and forced`);
    }

    const transactions = rawTransactions.map((raw, localIndex) => {
      const type = ethers.getBytes(raw)[0];
      const deposit = depositsByIndex.get(localIndex);
      const forced = forcedByIndex.get(localIndex);
      const kind: 'user' | 'deposit' | 'forced' = deposit
        ? 'deposit'
        : forced
          ? 'forced'
          : 'user';
      if ((deposit || forced) && type !== L1_ORIGIN_TRANSACTION_TYPE) {
        throw new Error(`${kind} record at transaction ${localIndex} is not type-0x7e`);
      }
      if (!deposit && !forced && type === L1_ORIGIN_TRANSACTION_TYPE) {
        throw new Error(`Unclassified type-0x7e transaction at local index ${localIndex}`);
      }
      if (deposit && l1OriginSourceHash(raw) !== deposit.sourceHash.toLowerCase()) {
        throw new Error(`Deposit source hash does not match type-0x7e envelope at index ${localIndex}`);
      }
      if (forced && l1OriginSourceHash(raw) !== forced.sourceHash.toLowerCase()) {
        throw new Error(`Forced source hash does not match type-0x7e envelope at index ${localIndex}`);
      }
      return { kind, encoded: raw };
    });

    const deposits = [...metadata.deposits]
      .sort((left, right) => left.l2TransactionIndex - right.l2TransactionIndex)
      .map((record) => ({
        transactionIndex: String(globalOffset + record.l2TransactionIndex),
        gasLimit: record.gasLimit.toString(),
        source: sourceJson(record.source),
        message: depositMessageJson(record.message),
        depositId: requireHash(record.depositId, 'deposit.depositId'),
        sourceHash: requireHash(record.sourceHash, 'deposit.sourceHash'),
      }));

    const forcedCalls = [...metadata.forcedCalls]
      .sort((left, right) => left.l2TransactionIndex - right.l2TransactionIndex)
      .map((record, index) => {
        const expected = expectedForcedQueue + BigInt(index);
        if (record.queueIndex !== expected) {
          throw new Error(`Forced queue discontinuity expected=${expected} actual=${record.queueIndex}`);
        }
        return {
          transactionIndex: String(globalOffset + record.l2TransactionIndex),
          source: sourceJson(record.source),
          queueIndex: record.queueIndex.toString(),
          enqueuer: requireAddress(record.enqueuer, 'forced.enqueuer'),
          target: requireAddress(record.target, 'forced.target'),
          gasLimit: record.gasLimit.toString(),
          data: requireHexBytes(record.data, 'forced.data'),
          callHash: requireHash(record.callHash, 'forced.callHash'),
          sourceHash: requireHash(record.sourceHash, 'forced.sourceHash'),
          result: {
            success: record.result.success,
            gasUsed: record.result.gasUsed.toString(),
            returnDataHash: requireHash(record.result.returnDataHash, 'forced.result.returnDataHash'),
          },
        };
      });
    return { transactions, deposits, forcedCalls };
  }

  private extractWithdrawals(
    receipts: RpcReceiptV3[],
    context: FaultProofBatchV3BuildContext,
    globalOffset: number,
  ): Record<string, unknown>[] {
    const records: Record<string, unknown>[] = [];
    for (let transactionIndex = 0; transactionIndex < receipts.length; transactionIndex += 1) {
      const logs = [...(receipts[transactionIndex].logs || [])]
        .filter((log) => !log.removed)
        .sort((left, right) => Number(parseQuantity(left.logIndex, 'log.logIndex') - parseQuantity(right.logIndex, 'log.logIndex')));
      for (const log of logs) {
        if (
          log.address.toLowerCase() !== context.l2MessagePasser.toLowerCase()
          || log.topics[0]?.toLowerCase() !== WITHDRAWAL_EVENT_TOPIC.toLowerCase()
        ) continue;

        const parsed = WITHDRAWAL_EVENT.parseLog({ topics: log.topics, data: log.data });
        if (!parsed) throw new Error(`Unable to decode WithdrawalMessagePassed log`);
        const [withdrawalId, nonce, from, to, l1Token, amount, formatVersion] = parsed.args;
        if (BigInt(formatVersion) !== WITHDRAWAL_FORMAT_VERSION) {
          throw new Error(`Unsupported withdrawal format version ${formatVersion}`);
        }
        const message = {
          sourceChainId: context.l2ChainId.toString(),
          destinationChainId: context.l1ChainId.toString(),
          l2MessagePasser: requireAddress(context.l2MessagePasser, 'l2MessagePasser'),
          l2Sender: requireAddress(context.l2Bridge, 'l2Bridge'),
          l1Bridge: requireAddress(context.settlementContract, 'settlementContract'),
          nonce: BigInt(nonce).toString(),
          token: requireAddress(l1Token, 'withdrawal.token'),
          from: requireAddress(from, 'withdrawal.from'),
          to: requireAddress(to, 'withdrawal.to'),
          amount: BigInt(amount).toString(),
        };
        const computedId = withdrawalMessageHash(message);
        if (computedId.toLowerCase() !== String(withdrawalId).toLowerCase()) {
          throw new Error(`Withdrawal message ID mismatch event=${withdrawalId} computed=${computedId}`);
        }
        records.push({
          transactionIndex: String(globalOffset + transactionIndex),
          logIndex: parseQuantity(log.logIndex, 'log.logIndex').toString(),
          message,
        });
      }
    }
    return records;
  }
}

function withdrawalMessageHash(message: Record<string, string>): string {
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
    ['bytes32', 'uint256', 'uint256', 'address', 'address', 'address', 'uint256', 'address', 'address', 'address', 'uint256'],
    [
      WITHDRAWAL_MESSAGE_DOMAIN_V3,
      message.sourceChainId,
      message.destinationChainId,
      message.l2MessagePasser,
      message.l2Sender,
      message.l1Bridge,
      message.nonce,
      message.token,
      message.from,
      message.to,
      message.amount,
    ],
  ));
}

function sourceJson(source: L1SourcePositionInput): Record<string, string> {
  return {
    blockNumber: source.blockNumber.toString(),
    transactionIndex: String(source.transactionIndex),
    logIndex: String(source.logIndex),
    blockHash: requireHash(source.blockHash, 'source.blockHash'),
    transactionHash: requireHash(source.transactionHash, 'source.transactionHash'),
  };
}

function depositMessageJson(message: DepositMessageV1Input): Record<string, string> {
  return {
    sourceChainId: message.sourceChainId.toString(),
    destinationChainId: message.destinationChainId.toString(),
    l1Bridge: requireAddress(message.l1Bridge, 'deposit.l1Bridge'),
    l2Bridge: requireAddress(message.l2Bridge, 'deposit.l2Bridge'),
    nonce: message.nonce.toString(),
    l1Token: requireAddress(message.l1Token, 'deposit.l1Token'),
    l2Token: requireAddress(message.l2Token, 'deposit.l2Token'),
    from: requireAddress(message.from, 'deposit.from'),
    to: requireAddress(message.to, 'deposit.to'),
    amount: message.amount.toString(),
  };
}

function uniqueRecordMap<T extends { l2TransactionIndex: number }>(
  records: readonly T[],
  label: string,
): Map<number, T> {
  const result = new Map<number, T>();
  for (const record of records) {
    if (!Number.isSafeInteger(record.l2TransactionIndex) || record.l2TransactionIndex < 0) {
      throw new Error(`Invalid ${label} L2 transaction index: ${record.l2TransactionIndex}`);
    }
    if (result.has(record.l2TransactionIndex)) {
      throw new Error(`Duplicate ${label} L2 transaction index: ${record.l2TransactionIndex}`);
    }
    result.set(record.l2TransactionIndex, record);
  }
  return result;
}

function l1OriginSourceHash(raw: string): string {
  const bytes = ethers.getBytes(raw);
  if (bytes[0] !== L1_ORIGIN_TRANSACTION_TYPE) {
    throw new Error('Expected type-0x7e transaction');
  }
  const decoded = ethers.decodeRlp(ethers.hexlify(bytes.slice(1)));
  if (!Array.isArray(decoded) || decoded.length !== 8 || typeof decoded[0] !== 'string') {
    throw new Error('Malformed type-0x7e transaction envelope');
  }
  return requireHash(decoded[0], 'type-0x7e.sourceHash').toLowerCase();
}

function requireAddress(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ethers.isAddress(value)) {
    throw new Error(`${field} must be a valid address`);
  }
  return ethers.getAddress(value);
}

function requireHash(value: unknown, field: string): string {
  const result = requireBytes32(value, field);
  if (result === ethers.ZeroHash) {
    throw new Error(`${field} must be non-zero`);
  }
  return result;
}

function requireBytes32(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ethers.isHexString(value, 32)) {
    throw new Error(`${field} must be bytes32`);
  }
  return value.toLowerCase();
}

function requireHexBytes(value: unknown, field: string, exactLength?: number): string {
  if (typeof value !== 'string' || !ethers.isHexString(value)) {
    throw new Error(`${field} must be canonical hex bytes`);
  }
  const bytes = ethers.getBytes(value);
  if (exactLength !== undefined && bytes.length !== exactLength) {
    throw new Error(`${field} must be exactly ${exactLength} bytes`);
  }
  return ethers.hexlify(bytes).toLowerCase();
}

function parseQuantity(value: unknown, field: string): bigint {
  if (typeof value !== 'string' || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value)) {
    throw new Error(`${field} must be a canonical JSON-RPC quantity`);
  }
  return BigInt(value);
}

function toQuantity(value: bigint): string {
  if (value < 0n) throw new Error('JSON-RPC quantity cannot be negative');
  return `0x${value.toString(16)}`;
}

function inclusiveRange(start: bigint, end: bigint): bigint[] {
  const count = end - start + 1n;
  if (count > 10_000n) throw new Error(`Codec V3 range exceeds 10,000 blocks`);
  return Array.from({ length: Number(count) }, (_, index) => start + BigInt(index));
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isSafeInteger(concurrency) || concurrency <= 0) {
    throw new Error(`Invalid concurrency: ${concurrency}`);
  }
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, values.length) },
    async () => {
      while (true) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= values.length) return;
        results[index] = await mapper(values[index], index);
      }
    },
  );
  await Promise.all(workers);
  return results;
}
