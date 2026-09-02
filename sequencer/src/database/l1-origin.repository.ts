import { PoolClient } from 'pg';
import { getPool } from './connection';

const ORIGIN_LOCK_ID = 1_414_513_999;

export type L1OriginKind = 'deposit' | 'forced';
export type L1OriginEventStatus = 'DISCOVERED' | 'PREPARED' | 'INCLUDED';

export interface L1SourcePositionJson {
  blockNumber: string;
  transactionIndex: string;
  logIndex: string;
  blockHash: string;
  transactionHash: string;
}

export interface DerivedOriginTransactionJson {
  kind: L1OriginKind;
  encoded: string;
  hash: string;
}

export interface DerivedDepositJson {
  transactionIndex: string;
  gasLimit: string;
  source: L1SourcePositionJson;
  sourceChainId: string;
  destinationChainId: string;
  l1Bridge: string;
  l2Bridge: string;
  nonce: string;
  l1Token: string;
  l2Token: string;
  from: string;
  to: string;
  amount: string;
  depositId: string;
  sourceHash: string;
}

export interface DerivedForcedCallJson {
  transactionIndex: string;
  source: L1SourcePositionJson;
  queueIndex: string;
  enqueuer: string;
  target: string;
  gasLimit: string;
  data: string;
  callHash: string;
  sourceHash: string;
  result?: ForcedExecutionResultJson;
}

export interface ForcedExecutionResultJson {
  success: boolean;
  gasUsed: string;
  returnDataHash: string;
}

export interface DerivedL1OriginsJson {
  l1OriginNumber: string;
  l1OriginHash: string;
  transactions: DerivedOriginTransactionJson[];
  deposits: DerivedDepositJson[];
  forcedCalls: DerivedForcedCallJson[];
  lastDepositSource: L1SourcePositionJson | null;
  forcedQueueStart: string;
  forcedQueueEnd: string;
  totalGasLimit: string;
}

export interface L1OriginDerivationState {
  activationL1Block: bigint;
  activationL1ParentHash: string;
  lastScannedL1Block: bigint;
  lastScannedL1BlockHash: string;
  lastDepositSource: L1SourcePositionJson | null;
  includedDepositSource: L1SourcePositionJson | null;
  discoveredForcedTail: bigint;
  includedForcedHead: bigint;
}

export interface OriginEventRow {
  source_hash: string;
  kind: L1OriginKind;
  l1_block_number: string;
  l1_block_hash: string;
  l1_transaction_index: number;
  l1_transaction_hash: string;
  l1_log_index: number;
  queue_index: string | null;
  gas_limit: string;
  raw_transaction: Buffer;
  transaction_hash: string;
  record_json: DerivedDepositJson | DerivedForcedCallJson;
  status: L1OriginEventStatus;
}

export interface PreparedOriginBlock {
  l2BlockNumber: bigint;
  l1OriginNumber: bigint;
  l1OriginHash: string;
  rawTransactions: string[];
  transactionHashes: string[];
  deposits: DerivedDepositJson[];
  forcedCalls: DerivedForcedCallJson[];
  noTxPool: boolean;
  consensusContext: OriginConsensusContextJson;
}

export interface IncludedOriginBlock extends PreparedOriginBlock {
  l2BlockHash: string;
}

export interface OriginSelectionLimits {
  maxTransactions: number;
  maxGas: bigint;
  allowForced: boolean;
}

/**
 * Consensus inputs authenticated by the Rust L1 proof verifier before a block
 * is prepared. Decimal strings keep the JSON durable and lossless in Postgres.
 */
export interface OriginConsensusContextJson {
  schema: 'teqoin-origin-consensus-context-v1';
  batchNumber: string;
  batchStartL2Block: string;
  configVersion: string;
  configHash: string;
  blocksPerBatch: string;
  l2BlockGasLimit: string;
  l2BlockTimeSeconds: string;
  maxSequencerDriftSeconds: string;
  maxL1OriginLagBlocks: string;
  originMaxTransactionsPerBlock: number;
  originMaxGasPerBlock: string;
  maxForcedCallGas: string;
  batchCodecVersion: string;
  batchCompressionVersion: string;
  l1Header: {
    number: string;
    hash: string;
    stateRoot: string;
    timestamp: string;
    gasLimit: string;
    prevRandao: string;
    parentBeaconBlockRoot: string;
  };
}

/**
 * Deterministically selects one block's L1-origin prefix. Forced calls reserve
 * capacity first so an arbitrary deposit backlog cannot censor the escape
 * hatch; the final transaction order remains deposits then forced calls.
 */
export function selectOriginRows(
  deposits: readonly OriginEventRow[],
  forcedCalls: readonly OriginEventRow[],
  includedForcedHead: bigint,
  limits: OriginSelectionLimits,
): { deposits: OriginEventRow[]; forcedCalls: OriginEventRow[]; gas: bigint } {
  if (limits.maxTransactions < 2 || limits.maxTransactions > 256 || limits.maxGas < 42_000n) {
    throw new Error('Invalid L1-origin block selection limits');
  }

  const selectedForced: OriginEventRow[] = [];
  let gas = 0n;
  if (limits.allowForced) {
    let expected = includedForcedHead;
    for (const row of forcedCalls) {
      const queueIndex = row.queue_index === null ? null : BigInt(row.queue_index);
      if (queueIndex !== expected) {
        throw new Error(`Forced queue discontinuity expected=${expected} actual=${queueIndex}`);
      }
      const rowGas = BigInt(row.gas_limit);
      if (selectedForced.length === limits.maxTransactions || gas + rowGas > limits.maxGas) break;
      selectedForced.push(row);
      gas += rowGas;
      expected += 1n;
    }
    if (forcedCalls.length > 0 && selectedForced.length === 0) {
      throw new Error('First pending forced call cannot fit in an otherwise empty L2 block');
    }
  }

  const selectedDeposits: OriginEventRow[] = [];
  for (const row of deposits) {
    if (selectedDeposits.length + selectedForced.length === limits.maxTransactions) break;
    const rowGas = BigInt(row.gas_limit);
    if (gas + rowGas > limits.maxGas) break;
    selectedDeposits.push(row);
    gas += rowGas;
  }
  if (deposits.length > 0 && selectedDeposits.length === 0 && selectedForced.length === 0) {
    throw new Error('First pending deposit cannot fit in an otherwise empty L2 block');
  }

  return { deposits: selectedDeposits, forcedCalls: selectedForced, gas };
}

export class L1OriginRepository {
  async initializeState(input: {
    activationL1Block: bigint;
    activationL1ParentHash: string;
    forcedQueueStart: bigint;
  }): Promise<L1OriginDerivationState> {
    return this.transaction(async (client) => {
      await client.query(
        `INSERT INTO l1_origin_derivation_state (
           singleton, activation_l1_block, activation_l1_parent_hash,
           last_scanned_l1_block, last_scanned_l1_block_hash,
           discovered_forced_tail, included_forced_head, included_deposit_source
         ) VALUES (TRUE, $1, $2, $3, $2, $4, $4, NULL)
         ON CONFLICT (singleton) DO NOTHING`,
        [
          input.activationL1Block.toString(),
          normalizeHash(input.activationL1ParentHash),
          (input.activationL1Block - 1n).toString(),
          input.forcedQueueStart.toString(),
        ],
      );
      const state = await this.readState(client, true);
      if (
        state.activationL1Block !== input.activationL1Block
        || state.activationL1ParentHash !== normalizeHash(input.activationL1ParentHash)
        || state.includedForcedHead < input.forcedQueueStart
      ) {
        throw new Error('Persisted L1-origin activation checkpoint does not match configuration');
      }
      return state;
    });
  }

  async getState(): Promise<L1OriginDerivationState> {
    const client = await getPool().connect();
    try {
      return await this.readState(client, false);
    } finally {
      client.release();
    }
  }

  async persistScan(
    expected: Pick<L1OriginDerivationState, 'lastScannedL1Block' | 'lastScannedL1BlockHash'>,
    derived: DerivedL1OriginsJson,
  ): Promise<void> {
    await this.transaction(async (client) => {
      const state = await this.readState(client, true);
      if (
        state.lastScannedL1Block !== expected.lastScannedL1Block
        || state.lastScannedL1BlockHash !== normalizeHash(expected.lastScannedL1BlockHash)
      ) {
        throw new Error('L1-origin scan cursor changed concurrently');
      }
      const records: Array<{
        kind: L1OriginKind;
        record: DerivedDepositJson | DerivedForcedCallJson;
        transaction: DerivedOriginTransactionJson;
      }> = [];
      let transactionOffset = 0;
      for (const record of derived.deposits) {
        records.push({ kind: 'deposit', record, transaction: derived.transactions[transactionOffset++] });
      }
      for (const record of derived.forcedCalls) {
        records.push({ kind: 'forced', record, transaction: derived.transactions[transactionOffset++] });
      }
      if (transactionOffset !== derived.transactions.length) {
        throw new Error('Rust L1-origin output record/transaction count mismatch');
      }

      for (const item of records) {
        if (!item.transaction || item.transaction.kind !== item.kind) {
          throw new Error('Rust L1-origin output transaction ordering mismatch');
        }
        const source = item.record.source;
        const inserted = await client.query(
          `INSERT INTO l1_origin_events (
             source_hash, kind, l1_block_number, l1_block_hash,
             l1_transaction_index, l1_transaction_hash, l1_log_index,
             queue_index, gas_limit, raw_transaction, transaction_hash, record_json
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           ON CONFLICT (source_hash) DO NOTHING
           RETURNING source_hash`,
          [
            normalizeHash(item.record.sourceHash),
            item.kind,
            source.blockNumber,
            normalizeHash(source.blockHash),
            checkedNumber(source.transactionIndex, 'source.transactionIndex'),
            normalizeHash(source.transactionHash),
            checkedNumber(source.logIndex, 'source.logIndex'),
            item.kind === 'forced' ? (item.record as DerivedForcedCallJson).queueIndex : null,
            item.record.gasLimit,
            hexToBuffer(item.transaction.encoded),
            normalizeHash(item.transaction.hash),
            JSON.stringify(item.record),
          ],
        );
        if (!inserted.rowCount) {
          const existing = await client.query(
            `SELECT kind, transaction_hash, raw_transaction,
                    record_json = $2::jsonb AS record_matches
             FROM l1_origin_events WHERE source_hash=$1 FOR UPDATE`,
            [normalizeHash(item.record.sourceHash), JSON.stringify(item.record)],
          );
          const row = existing.rows[0];
          if (
            !row
            || row.kind !== item.kind
            || normalizeHash(row.transaction_hash) !== normalizeHash(item.transaction.hash)
            || bufferToHex(row.raw_transaction) !== item.transaction.encoded.toLowerCase()
            || !row.record_matches
          ) {
            throw new Error(`Conflicting persisted L1-origin source ${item.record.sourceHash}`);
          }
        }

        if (item.kind === 'deposit') {
          const deposit = item.record as DerivedDepositJson;
          await client.query(
            `INSERT INTO deposits (
               deposit_id, token_address, recipient, amount, l1_block_number,
               l1_tx_hash, processed
             ) VALUES ($1,$2,$3,$4,$5,$6,FALSE)
             ON CONFLICT (deposit_id) DO NOTHING`,
            [
              normalizeHash(deposit.depositId),
              deposit.l1Token.toLowerCase(),
              deposit.to.toLowerCase(),
              deposit.amount,
              deposit.source.blockNumber,
              normalizeHash(deposit.source.transactionHash),
            ],
          );
        }
      }

      await client.query(
        `UPDATE l1_origin_derivation_state
         SET last_scanned_l1_block=$1,
             last_scanned_l1_block_hash=$2,
             last_deposit_source=$3,
             discovered_forced_tail=$4,
             updated_at=NOW()
         WHERE singleton=TRUE`,
        [
          derived.l1OriginNumber,
          normalizeHash(derived.l1OriginHash),
          derived.lastDepositSource ? JSON.stringify(derived.lastDepositSource) : null,
          derived.forcedQueueEnd,
        ],
      );
    });
  }

  async prepareBlock(
    l2BlockNumber: bigint,
    limits: OriginSelectionLimits,
    consensusContext: OriginConsensusContextJson,
  ): Promise<PreparedOriginBlock> {
    return this.transaction(async (client) => {
      validateConsensusContext(consensusContext, l2BlockNumber, limits);
      const existing = await client.query(
        `SELECT * FROM l2_origin_blocks WHERE l2_block_number=$1 FOR UPDATE`,
        [l2BlockNumber.toString()],
      );
      if (existing.rowCount) {
        if (existing.rows[0].status !== 'PREPARED') {
          throw new Error(`L2 origin block ${l2BlockNumber} is already included`);
        }
        const prepared = rowToPreparedBlock(existing.rows[0]);
        if (canonicalJson(prepared.consensusContext) !== canonicalJson(consensusContext)) {
          throw new Error(`Prepared L2 origin block ${l2BlockNumber} has a different consensus context`);
        }
        return prepared;
      }

      const other = await client.query(
        `SELECT l2_block_number FROM l2_origin_blocks WHERE status='PREPARED' FOR UPDATE`,
      );
      if (other.rowCount) {
        throw new Error(`Unresolved prepared L2 origin block ${other.rows[0].l2_block_number}`);
      }

      const state = await this.readState(client, true);
      if (
        state.lastScannedL1Block !== BigInt(consensusContext.l1Header.number)
        || state.lastScannedL1BlockHash !== normalizeHash(consensusContext.l1Header.hash)
      ) {
        throw new Error('Finalized L1 origin changed while preparing the authenticated payload');
      }
      const depositRows = await client.query<OriginEventRow>(
        `SELECT * FROM l1_origin_events
         WHERE status='DISCOVERED' AND kind='deposit'
         ORDER BY l1_block_number, l1_transaction_index, l1_log_index
         LIMIT $1 FOR UPDATE`,
        [limits.maxTransactions],
      );
      const forcedRows = limits.allowForced
        ? await client.query<OriginEventRow>(
          `SELECT * FROM l1_origin_events
           WHERE status='DISCOVERED' AND kind='forced' AND queue_index >= $1
           ORDER BY queue_index
           LIMIT $2 FOR UPDATE`,
          [state.includedForcedHead.toString(), limits.maxTransactions],
        )
        : { rows: [] as OriginEventRow[] };
      const selected = selectOriginRows(
        depositRows.rows,
        forcedRows.rows,
        state.includedForcedHead,
        limits,
      );
      const rows = [...selected.deposits, ...selected.forcedCalls];
      const transactionHashes = rows.map((row) => normalizeHash(row.transaction_hash));
      const deposits = selected.deposits.map((row, index) => ({
        ...(row.record_json as DerivedDepositJson),
        transactionIndex: String(index),
      }));
      const forcedCalls = selected.forcedCalls.map((row, index) => ({
        ...(row.record_json as DerivedForcedCallJson),
        transactionIndex: String(deposits.length + index),
      }));

      if (rows.length) {
        await client.query(
          `UPDATE l1_origin_events
           SET status='PREPARED', prepared_l2_block=$1, updated_at=NOW()
           WHERE source_hash = ANY($2::varchar[])`,
          [l2BlockNumber.toString(), rows.map((row) => row.source_hash)],
        );
      }

      // The authenticated origin prefix is always first. Ordinary user
      // transactions may fill whatever block capacity remains; a backlog must
      // never suppress the txpool for an unbounded number of blocks.
      const noTxPool = false;

      await client.query(
        `INSERT INTO l2_origin_blocks (
           l2_block_number, status, l1_origin_number, l1_origin_hash,
           raw_transactions, transaction_hashes, deposits, forced_calls, no_tx_pool,
           consensus_context
         ) VALUES ($1,'PREPARED',$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          l2BlockNumber.toString(),
          state.lastScannedL1Block.toString(),
          state.lastScannedL1BlockHash,
          JSON.stringify(rows.map((row) => bufferToHex(row.raw_transaction))),
          JSON.stringify(transactionHashes),
          JSON.stringify(deposits),
          JSON.stringify(forcedCalls),
          noTxPool,
          JSON.stringify(consensusContext),
        ],
      );

      return {
        l2BlockNumber,
        l1OriginNumber: state.lastScannedL1Block,
        l1OriginHash: state.lastScannedL1BlockHash,
        rawTransactions: rows.map((row) => bufferToHex(row.raw_transaction)),
        transactionHashes,
        deposits,
        forcedCalls,
        noTxPool,
        consensusContext,
      };
    });
  }

  async abortPreparedBlock(l2BlockNumber: bigint): Promise<void> {
    await this.transaction(async (client) => {
      const row = await client.query(
        `SELECT status FROM l2_origin_blocks WHERE l2_block_number=$1 FOR UPDATE`,
        [l2BlockNumber.toString()],
      );
      if (!row.rowCount) return;
      if (row.rows[0].status !== 'PREPARED') {
        throw new Error(`Cannot abort included L2 origin block ${l2BlockNumber}`);
      }
      await client.query(
        `UPDATE l1_origin_events
         SET status='DISCOVERED', prepared_l2_block=NULL, updated_at=NOW()
         WHERE status='PREPARED' AND prepared_l2_block=$1`,
        [l2BlockNumber.toString()],
      );
      await client.query(`DELETE FROM l2_origin_blocks WHERE l2_block_number=$1`, [l2BlockNumber.toString()]);
    });
  }

  async commitPreparedBlock(input: {
    l2BlockNumber: bigint;
    l2BlockHash: string;
    forcedResults: ReadonlyMap<string, ForcedExecutionResultJson>;
  }): Promise<IncludedOriginBlock> {
    return this.transaction(async (client) => {
      const result = await client.query(
        `SELECT * FROM l2_origin_blocks WHERE l2_block_number=$1 FOR UPDATE`,
        [input.l2BlockNumber.toString()],
      );
      if (!result.rowCount) throw new Error(`Missing prepared L2 origin block ${input.l2BlockNumber}`);
      const row = result.rows[0];
      if (row.status === 'INCLUDED') return rowToIncludedBlock(row);

      const prepared = rowToPreparedBlock(row);
      const forcedCalls = prepared.forcedCalls.map((forced, index) => {
        const transactionHash = prepared.transactionHashes[prepared.deposits.length + index];
        const execution = input.forcedResults.get(transactionHash.toLowerCase());
        if (!execution) throw new Error(`Missing forced execution result for ${transactionHash}`);
        return { ...forced, result: execution };
      });
      const eventRows = await client.query<OriginEventRow>(
        `SELECT * FROM l1_origin_events
         WHERE status='PREPARED' AND prepared_l2_block=$1
         ORDER BY kind, l1_block_number, l1_transaction_index, l1_log_index
         FOR UPDATE`,
        [input.l2BlockNumber.toString()],
      );
      if (eventRows.rowCount !== prepared.transactionHashes.length) {
        throw new Error('Prepared L1-origin event count changed before block commit');
      }

      await client.query(
        `UPDATE l1_origin_events
         SET status='INCLUDED', included_l2_block=$1, included_l2_block_hash=$2,
             prepared_l2_block=NULL, updated_at=NOW()
         WHERE status='PREPARED' AND prepared_l2_block=$1`,
        [input.l2BlockNumber.toString(), normalizeHash(input.l2BlockHash)],
      );
      for (let index = 0; index < prepared.deposits.length; index += 1) {
        const deposit = prepared.deposits[index];
        await client.query(
          `UPDATE deposits SET processed=TRUE, l2_tx_hash=$2, processed_at=NOW()
           WHERE deposit_id=$1`,
          [normalizeHash(deposit.depositId), prepared.transactionHashes[index]],
        );
      }
      if (prepared.deposits.length) {
        const includedDepositSource = prepared.deposits[prepared.deposits.length - 1].source;
        await client.query(
          `UPDATE l1_origin_derivation_state
           SET included_deposit_source=$1::jsonb, updated_at=NOW()
           WHERE singleton=TRUE`,
          [JSON.stringify(includedDepositSource)],
        );
      }
      if (forcedCalls.length) {
        const expectedEnd = BigInt(forcedCalls[forcedCalls.length - 1].queueIndex) + 1n;
        const state = await this.readState(client, true);
        if (BigInt(forcedCalls[0].queueIndex) !== state.includedForcedHead) {
          throw new Error('Included forced queue no longer starts at persisted head');
        }
        await client.query(
          `UPDATE l1_origin_derivation_state SET included_forced_head=$1, updated_at=NOW()
           WHERE singleton=TRUE`,
          [expectedEnd.toString()],
        );
      }
      await client.query(
        `UPDATE l2_origin_blocks
         SET status='INCLUDED', l2_block_hash=$2, forced_calls=$3, included_at=NOW()
         WHERE l2_block_number=$1`,
        [
          input.l2BlockNumber.toString(),
          normalizeHash(input.l2BlockHash),
          JSON.stringify(forcedCalls),
        ],
      );
      return {
        ...prepared,
        forcedCalls,
        l2BlockHash: normalizeHash(input.l2BlockHash),
      };
    });
  }

  async listPreparedBlocks(): Promise<PreparedOriginBlock[]> {
    const result = await getPool().query(
      `SELECT * FROM l2_origin_blocks WHERE status='PREPARED' ORDER BY l2_block_number`,
    );
    return result.rows.map(rowToPreparedBlock);
  }

  async getIncludedBlock(l2BlockNumber: bigint): Promise<IncludedOriginBlock | null> {
    const result = await getPool().query(
      `SELECT * FROM l2_origin_blocks WHERE status='INCLUDED' AND l2_block_number=$1`,
      [l2BlockNumber.toString()],
    );
    return result.rowCount ? rowToIncludedBlock(result.rows[0]) : null;
  }

  async getIncludedBlocks(
    l2StartBlock: bigint,
    l2EndBlock: bigint,
  ): Promise<IncludedOriginBlock[]> {
    if (l2StartBlock < 1n || l2EndBlock < l2StartBlock) {
      throw new Error('Invalid included L1-origin block range');
    }
    const count = l2EndBlock - l2StartBlock + 1n;
    if (count > 10_000n) throw new Error('Included L1-origin block range exceeds 10,000 blocks');
    const result = await getPool().query(
      `SELECT * FROM l2_origin_blocks
       WHERE status='INCLUDED' AND l2_block_number BETWEEN $1 AND $2
       ORDER BY l2_block_number`,
      [l2StartBlock.toString(), l2EndBlock.toString()],
    );
    if (BigInt(result.rowCount ?? 0) !== count) {
      throw new Error(
        `Incomplete durable L1-origin metadata range ${l2StartBlock}-${l2EndBlock}: `
        + `expected=${count} actual=${result.rowCount ?? 0}`,
      );
    }
    return result.rows.map((row: unknown, index: number) => {
      const block = rowToIncludedBlock(row);
      const expected = l2StartBlock + BigInt(index);
      if (block.l2BlockNumber !== expected) {
        throw new Error(`Non-contiguous durable L1-origin metadata at block ${expected}`);
      }
      return block;
    });
  }

  private async readState(client: PoolClient, forUpdate: boolean): Promise<L1OriginDerivationState> {
    const result = await client.query(
      `SELECT * FROM l1_origin_derivation_state WHERE singleton=TRUE${forUpdate ? ' FOR UPDATE' : ''}`,
    );
    if (!result.rowCount) throw new Error('L1-origin derivation state is not initialized');
    const row = result.rows[0];
    return {
      activationL1Block: BigInt(row.activation_l1_block),
      activationL1ParentHash: normalizeHash(row.activation_l1_parent_hash),
      lastScannedL1Block: BigInt(row.last_scanned_l1_block),
      lastScannedL1BlockHash: normalizeHash(row.last_scanned_l1_block_hash),
      lastDepositSource: row.last_deposit_source,
      includedDepositSource: row.included_deposit_source,
      discoveredForcedTail: BigInt(row.discovered_forced_tail),
      includedForcedHead: BigInt(row.included_forced_head),
    };
  }

  private async transaction<T>(callback: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await getPool().connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      await client.query('SELECT pg_advisory_xact_lock($1)', [ORIGIN_LOCK_ID]);
      const value = await callback(client);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

function rowToPreparedBlock(row: any): PreparedOriginBlock {
  const transactionHashes = parseJsonArray<string>(row.transaction_hashes);
  return {
    l2BlockNumber: BigInt(row.l2_block_number),
    l1OriginNumber: BigInt(row.l1_origin_number),
    l1OriginHash: normalizeHash(row.l1_origin_hash),
    rawTransactions: parseJsonArray<string>(row.raw_transactions).map(normalizeHexBytes),
    transactionHashes: transactionHashes.map(normalizeHash),
    deposits: parseJsonArray<DerivedDepositJson>(row.deposits),
    forcedCalls: parseJsonArray<DerivedForcedCallJson>(row.forced_calls),
    noTxPool: Boolean(row.no_tx_pool),
    consensusContext: parseConsensusContext(row.consensus_context),
  };
}

function rowToIncludedBlock(row: any): IncludedOriginBlock {
  return { ...rowToPreparedBlock(row), l2BlockHash: normalizeHash(row.l2_block_hash) };
}

function parseJsonArray<T>(value: unknown): T[] {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  if (!Array.isArray(parsed)) throw new Error('Invalid persisted L1-origin JSON array');
  return parsed as T[];
}

function checkedNumber(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`${name} is outside safe integer range`);
  return parsed;
}

function normalizeHash(value: string): string {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) throw new Error(`Invalid bytes32 value: ${value}`);
  return value.toLowerCase();
}

function hexToBuffer(value: string): Buffer {
  if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(value)) throw new Error('Invalid non-empty hex bytes');
  return Buffer.from(value.slice(2), 'hex');
}

function bufferToHex(value: Buffer): string {
  return `0x${value.toString('hex')}`;
}

function normalizeHexBytes(value: string): string {
  if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(value)) throw new Error('Invalid persisted raw transaction');
  return value.toLowerCase();
}

function parseConsensusContext(value: unknown): OriginConsensusContextJson {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Missing persisted L1-origin consensus context');
  }
  const context = parsed as OriginConsensusContextJson;
  validateConsensusContextShape(context);
  return context;
}

function validateConsensusContext(
  context: OriginConsensusContextJson,
  l2BlockNumber: bigint,
  limits: OriginSelectionLimits,
): void {
  validateConsensusContextShape(context);
  const start = canonicalUint(context.batchStartL2Block, 'batchStartL2Block');
  const maximum = canonicalUint(context.blocksPerBatch, 'blocksPerBatch');
  const end = start + maximum - 1n;
  if (l2BlockNumber < start || l2BlockNumber > end) {
    throw new Error(`L2 block ${l2BlockNumber} is outside authenticated batch ${context.batchNumber}`);
  }
  if (
    limits.maxTransactions !== context.originMaxTransactionsPerBlock
    || limits.maxGas !== canonicalUint(context.originMaxGasPerBlock, 'originMaxGasPerBlock')
  ) {
    throw new Error('Origin selection limits differ from authenticated SystemConfig');
  }
}

function validateConsensusContextShape(context: OriginConsensusContextJson): void {
  if (context.schema !== 'teqoin-origin-consensus-context-v1') {
    throw new Error('Unsupported L1-origin consensus context schema');
  }
  for (const [name, value] of Object.entries({
    batchNumber: context.batchNumber,
    batchStartL2Block: context.batchStartL2Block,
    configVersion: context.configVersion,
    blocksPerBatch: context.blocksPerBatch,
    l2BlockGasLimit: context.l2BlockGasLimit,
    l2BlockTimeSeconds: context.l2BlockTimeSeconds,
    maxSequencerDriftSeconds: context.maxSequencerDriftSeconds,
    maxL1OriginLagBlocks: context.maxL1OriginLagBlocks,
    originMaxGasPerBlock: context.originMaxGasPerBlock,
    maxForcedCallGas: context.maxForcedCallGas,
    batchCodecVersion: context.batchCodecVersion,
    batchCompressionVersion: context.batchCompressionVersion,
  })) canonicalUint(value, name);
  if (!Number.isSafeInteger(context.originMaxTransactionsPerBlock)) {
    throw new Error('Invalid originMaxTransactionsPerBlock in consensus context');
  }
  normalizeHash(context.configHash);
  normalizeHash(context.l1Header.hash);
  normalizeHash(context.l1Header.stateRoot);
  normalizeHash(context.l1Header.prevRandao);
  normalizeHash(context.l1Header.parentBeaconBlockRoot);
  canonicalUint(context.l1Header.number, 'l1Header.number');
  canonicalUint(context.l1Header.timestamp, 'l1Header.timestamp');
  canonicalUint(context.l1Header.gasLimit, 'l1Header.gasLimit');
}

function canonicalUint(value: string, field: string): bigint {
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) throw new Error(`${field} must be canonical decimal`);
  return BigInt(value);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, nested]) => `${JSON.stringify(key)}:${canonicalJson(nested)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}
