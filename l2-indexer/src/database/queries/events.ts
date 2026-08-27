  import config from '../../config';
import { query } from '../connection';

const DEFAULT_REPLAY_TYPES = ['bridge_event', 'token_transfer', 'eth_transfer'] as const;

export type ReplayEventType = typeof DEFAULT_REPLAY_TYPES[number];
export type ReplayChain = 'L1' | 'L2' | 'all';

export interface ReplayCursorParts {
  timestamp: number;
  chainOrder: number;
  blockNumber: number;
  transactionIndex: number;
  logIndex: number;
  phase: number;
  txHash: string;
  eventId: string;
}

export interface ReplayEventRow {
  eventType: ReplayEventType;
  chain: 'L1' | 'L2';
  timestamp: bigint;
  blockNumber: bigint;
  transactionIndex: number | null;
  logIndex: number | null;
  phase: number;
  txHash: string | null;
  address: string | null;
  eventId: string;
  eventName: string | null;
  tokenAddress: string | null;
  fromAddress: string | null;
  toAddress: string | null;
  amount: string | null;
  rawData: string | null;
  topic1: string | null;
  topic2: string | null;
  bridgeRelated: boolean;
  bridgeId: string | null;
  direction: string | null;
  status: string | null;
  gasPrice: string | null;
  gasLimit: string | null;
  txStatus: boolean | null;
  isContractCall: boolean;
  sortTimestamp: bigint;
  chainOrder: number;
}

export interface ReplayEventQueryParams {
  address?: string;
  types?: ReplayEventType[];
  chain?: ReplayChain;
  limit: number;
  after?: ReplayCursorParts | null;
  until?: ReplayCursorParts | null;
  fromTimestamp?: number | null;
  toTimestamp?: number | null;
  order?: 'asc' | 'desc';
}

const paddedTopicForAddress = (address: string): string =>
  `0x000000000000000000000000${address.toLowerCase().slice(2)}`;

const L2_BRIDGE_ADDRESSES = config.bridge.l2Addresses.map((address) => address.toLowerCase());
const PRIMARY_L2_BRIDGE_ADDRESS = (config.bridge.l2Address || config.bridge.l2Addresses[0] || '').toLowerCase();
const L1_BRIDGE_ADDRESS = config.bridge.l1Address.toLowerCase();
const TRANSFER_TOPIC0 = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

export function encodeReplayCursor(parts: ReplayCursorParts): string {
  return Buffer.from(JSON.stringify(parts), 'utf8').toString('base64url');
}

export function decodeReplayCursor(cursor: string): ReplayCursorParts {
  const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as ReplayCursorParts;

  if (
    typeof parsed.timestamp !== 'number' ||
    typeof parsed.chainOrder !== 'number' ||
    typeof parsed.blockNumber !== 'number' ||
    typeof parsed.transactionIndex !== 'number' ||
    typeof parsed.logIndex !== 'number' ||
    typeof parsed.phase !== 'number' ||
    typeof parsed.txHash !== 'string' ||
    typeof parsed.eventId !== 'string'
  ) {
    throw new Error('Invalid replay cursor');
  }

  return parsed;
}

function wantsType(types: ReplayEventType[], type: ReplayEventType): boolean {
  return types.includes(type);
}

function wantsChain(chain: ReplayChain, target: 'L1' | 'L2'): boolean {
  return chain === 'all' || chain === target;
}

async function getLatestReplayEventsWithoutFilters(
  params: ReplayEventQueryParams,
  types: ReplayEventType[],
  chain: ReplayChain,
  orderDirection: 'ASC' | 'DESC'
): Promise<ReplayEventRow[]> {
  const sourceLimit = Math.max(params.limit, 25);
  const sources: string[] = [];

  if (wantsType(types, 'eth_transfer') && wantsChain(chain, 'L2')) {
    sources.push(`
      (
        SELECT
          'eth_transfer'::text AS "eventType",
          'L2'::text AS chain,
          t.timestamp::bigint AS timestamp,
          t.block_number::bigint AS "blockNumber",
          t.transaction_index::int AS "transactionIndex",
          NULL::int AS "logIndex",
          0::int AS phase,
          lower(t.hash) AS "txHash",
          lower(t.to_address) AS address,
          concat('L2:eth_transfer:', lower(t.hash)) AS "eventId",
          NULL::text AS "eventName",
          NULL::text AS "tokenAddress",
          lower(t.from_address) AS "fromAddress",
          lower(t.to_address) AS "toAddress",
          t.value::text AS amount,
          NULL::text AS "rawData",
          NULL::text AS topic1,
          NULL::text AS topic2,
          (
            lower(t.from_address) = ANY($1::text[])
            OR lower(COALESCE(t.to_address, '')) = ANY($1::text[])
          ) AS "bridgeRelated",
          NULL::text AS "bridgeId",
          NULL::text AS direction,
          CASE WHEN t.status THEN 'success' ELSE 'failed' END AS status,
          t.gas_price::text AS "gasPrice",
          t.gas_limit::text AS "gasLimit",
          t.status AS "txStatus",
          (t.input IS NOT NULL AND t.input <> '0x') AS "isContractCall",
          t.timestamp::bigint AS "sortTimestamp",
          2::int AS "chainOrder"
        FROM transactions t
        WHERE COALESCE(t.value, '0') <> '0'
        ORDER BY t.timestamp ${orderDirection}, t.block_number ${orderDirection}, t.transaction_index ${orderDirection}, t.hash ${orderDirection}
        LIMIT $5
      )
    `);
  }

  if (wantsType(types, 'token_transfer') && wantsChain(chain, 'L2')) {
    sources.push(`
      (
        SELECT
          'token_transfer'::text AS "eventType",
          'L2'::text AS chain,
          t.timestamp::bigint AS timestamp,
          l.block_number::bigint AS "blockNumber",
          t.transaction_index::int AS "transactionIndex",
          l.log_index::int AS "logIndex",
          1::int AS phase,
          lower(l.transaction_hash) AS "txHash",
          lower(l.address) AS address,
          concat('L2:token_transfer:', lower(l.transaction_hash), ':', l.log_index::text) AS "eventId",
          NULL::text AS "eventName",
          lower(l.address) AS "tokenAddress",
          CASE WHEN l.topic1 IS NOT NULL AND length(l.topic1) = 66 THEN lower('0x' || right(l.topic1, 40)) ELSE NULL END AS "fromAddress",
          CASE WHEN l.topic2 IS NOT NULL AND length(l.topic2) = 66 THEN lower('0x' || right(l.topic2, 40)) ELSE NULL END AS "toAddress",
          NULL::text AS amount,
          l.data AS "rawData",
          l.topic1,
          l.topic2,
          (
            lower(t.from_address) = ANY($1::text[])
            OR lower(COALESCE(t.to_address, '')) = ANY($1::text[])
          ) AS "bridgeRelated",
          NULL::text AS "bridgeId",
          NULL::text AS direction,
          CASE WHEN t.status THEN 'success' ELSE 'failed' END AS status,
          NULL::text AS "gasPrice",
          NULL::text AS "gasLimit",
          t.status AS "txStatus",
          false AS "isContractCall",
          t.timestamp::bigint AS "sortTimestamp",
          2::int AS "chainOrder"
        FROM logs l
        JOIN transactions t ON t.hash = l.transaction_hash
        WHERE l.topic0 = $2
        ORDER BY l.block_number ${orderDirection}, t.transaction_index ${orderDirection}, l.log_index ${orderDirection}
        LIMIT $5
      )
    `);
  }

  if (wantsType(types, 'bridge_event')) {
    if (wantsChain(chain, 'L1')) {
      sources.push(`
        (
          SELECT
            'bridge_event'::text AS "eventType",
            'L1'::text AS chain,
            bd.l1_timestamp::bigint AS timestamp,
            bd.l1_block_number::bigint AS "blockNumber",
            NULL::int AS "transactionIndex",
            NULL::int AS "logIndex",
            0::int AS phase,
            lower(bd.l1_tx_hash) AS "txHash",
            NULLIF($3, '') AS address,
            concat('L1:bridge_event:Deposited:', lower(bd.l1_tx_hash)) AS "eventId",
            'Deposited'::text AS "eventName",
            lower(bd.token_address) AS "tokenAddress",
            lower(bd.from_address) AS "fromAddress",
            lower(bd.to_address) AS "toAddress",
            bd.amount::text AS amount,
            NULL::text AS "rawData",
            NULL::text AS topic1,
            NULL::text AS topic2,
            true AS "bridgeRelated",
            lower(bd.bridge_id) AS "bridgeId",
            bd.direction,
            bd.status,
            NULL::text AS "gasPrice",
            NULL::text AS "gasLimit",
            NULL::boolean AS "txStatus",
            false AS "isContractCall",
            bd.l1_timestamp::bigint AS "sortTimestamp",
            1::int AS "chainOrder"
          FROM bridge_deposits bd
          WHERE bd.l1_tx_hash IS NOT NULL AND bd.l1_timestamp IS NOT NULL
          ORDER BY bd.l1_timestamp ${orderDirection}, bd.l1_block_number ${orderDirection}
          LIMIT $5
        )
      `);

      sources.push(`
        (
          SELECT
            'bridge_event'::text AS "eventType",
            'L1'::text AS chain,
            bw.l1_queue_timestamp::bigint AS timestamp,
            bw.l1_queue_block_number::bigint AS "blockNumber",
            NULL::int AS "transactionIndex",
            NULL::int AS "logIndex",
            4::int AS phase,
            lower(bw.l1_queue_tx_hash) AS "txHash",
            NULLIF($3, '') AS address,
            concat('L1:bridge_event:WithdrawalQueued:', lower(bw.l1_queue_tx_hash)) AS "eventId",
            'WithdrawalQueued'::text AS "eventName",
            lower(bw.token_address) AS "tokenAddress",
            lower(bw.from_address) AS "fromAddress",
            lower(bw.to_address) AS "toAddress",
            bw.amount::text AS amount,
            NULL::text AS "rawData",
            NULL::text AS topic1,
            NULL::text AS topic2,
            true AS "bridgeRelated",
            lower(bw.bridge_id) AS "bridgeId",
            bw.direction,
            bw.status,
            NULL::text AS "gasPrice",
            NULL::text AS "gasLimit",
            NULL::boolean AS "txStatus",
            false AS "isContractCall",
            bw.l1_queue_timestamp::bigint AS "sortTimestamp",
            1::int AS "chainOrder"
          FROM bridge_withdrawals bw
          WHERE bw.l1_queue_tx_hash IS NOT NULL AND bw.l1_queue_timestamp IS NOT NULL
          ORDER BY bw.l1_queue_timestamp ${orderDirection}, bw.l1_queue_block_number ${orderDirection}
          LIMIT $5
        )
      `);

      sources.push(`
        (
          SELECT
            'bridge_event'::text AS "eventType",
            'L1'::text AS chain,
            bw.l1_finalization_timestamp::bigint AS timestamp,
            bw.l1_finalization_block_number::bigint AS "blockNumber",
            NULL::int AS "transactionIndex",
            NULL::int AS "logIndex",
            5::int AS phase,
            lower(bw.l1_finalization_tx_hash) AS "txHash",
            NULLIF($3, '') AS address,
            concat('L1:bridge_event:WithdrawalFinalized:', lower(bw.l1_finalization_tx_hash)) AS "eventId",
            'WithdrawalFinalized'::text AS "eventName",
            lower(bw.token_address) AS "tokenAddress",
            lower(bw.from_address) AS "fromAddress",
            lower(bw.to_address) AS "toAddress",
            bw.amount::text AS amount,
            NULL::text AS "rawData",
            NULL::text AS topic1,
            NULL::text AS topic2,
            true AS "bridgeRelated",
            lower(bw.bridge_id) AS "bridgeId",
            bw.direction,
            bw.status,
            NULL::text AS "gasPrice",
            NULL::text AS "gasLimit",
            NULL::boolean AS "txStatus",
            false AS "isContractCall",
            bw.l1_finalization_timestamp::bigint AS "sortTimestamp",
            1::int AS "chainOrder"
          FROM bridge_withdrawals bw
          WHERE bw.l1_finalization_tx_hash IS NOT NULL AND bw.l1_finalization_timestamp IS NOT NULL
          ORDER BY bw.l1_finalization_timestamp ${orderDirection}, bw.l1_finalization_block_number ${orderDirection}
          LIMIT $5
        )
      `);
    }

    if (wantsChain(chain, 'L2')) {
      sources.push(`
        (
          SELECT
            'bridge_event'::text AS "eventType",
            'L2'::text AS chain,
            bd.l2_timestamp::bigint AS timestamp,
            bd.l2_block_number::bigint AS "blockNumber",
            tx.transaction_index::int AS "transactionIndex",
            NULL::int AS "logIndex",
            2::int AS phase,
            lower(bd.l2_tx_hash) AS "txHash",
            lower(COALESCE(tx.to_address, NULLIF($4, ''))) AS address,
            concat('L2:bridge_event:DepositProcessed:', lower(bd.l2_tx_hash)) AS "eventId",
            'DepositProcessed'::text AS "eventName",
            lower(bd.token_address) AS "tokenAddress",
            lower(bd.from_address) AS "fromAddress",
            lower(bd.to_address) AS "toAddress",
            bd.amount::text AS amount,
            NULL::text AS "rawData",
            NULL::text AS topic1,
            NULL::text AS topic2,
            true AS "bridgeRelated",
            lower(bd.bridge_id) AS "bridgeId",
            bd.direction,
            bd.status,
            NULL::text AS "gasPrice",
            NULL::text AS "gasLimit",
            tx.status AS "txStatus",
            true AS "isContractCall",
            bd.l2_timestamp::bigint AS "sortTimestamp",
            2::int AS "chainOrder"
          FROM bridge_deposits bd
          LEFT JOIN transactions tx ON tx.hash = bd.l2_tx_hash
          WHERE bd.l2_tx_hash IS NOT NULL AND bd.l2_timestamp IS NOT NULL
          ORDER BY bd.l2_timestamp ${orderDirection}, bd.l2_block_number ${orderDirection}
          LIMIT $5
        )
      `);

      sources.push(`
        (
          SELECT
            'bridge_event'::text AS "eventType",
            'L2'::text AS chain,
            bw.l2_timestamp::bigint AS timestamp,
            bw.l2_block_number::bigint AS "blockNumber",
            tx.transaction_index::int AS "transactionIndex",
            NULL::int AS "logIndex",
            3::int AS phase,
            lower(bw.l2_tx_hash) AS "txHash",
            lower(COALESCE(tx.to_address, NULLIF($4, ''))) AS address,
            concat('L2:bridge_event:WithdrawalInitiated:', lower(bw.l2_tx_hash)) AS "eventId",
            'WithdrawalInitiated'::text AS "eventName",
            lower(bw.token_address) AS "tokenAddress",
            lower(bw.from_address) AS "fromAddress",
            lower(bw.to_address) AS "toAddress",
            bw.amount::text AS amount,
            NULL::text AS "rawData",
            NULL::text AS topic1,
            NULL::text AS topic2,
            true AS "bridgeRelated",
            lower(bw.bridge_id) AS "bridgeId",
            bw.direction,
            bw.status,
            NULL::text AS "gasPrice",
            NULL::text AS "gasLimit",
            tx.status AS "txStatus",
            true AS "isContractCall",
            bw.l2_timestamp::bigint AS "sortTimestamp",
            2::int AS "chainOrder"
          FROM bridge_withdrawals bw
          LEFT JOIN transactions tx ON tx.hash = bw.l2_tx_hash
          WHERE bw.l2_tx_hash IS NOT NULL AND bw.l2_timestamp IS NOT NULL
          ORDER BY bw.l2_timestamp ${orderDirection}, bw.l2_block_number ${orderDirection}
          LIMIT $5
        )
      `);
    }
  }

  if (sources.length === 0) return [];

  const text = `
    SELECT *
    FROM (${sources.join(' UNION ALL ')}) events
    ORDER BY
      "sortTimestamp" ${orderDirection},
      "chainOrder" ${orderDirection},
      "blockNumber" ${orderDirection},
      COALESCE("transactionIndex", -1) ${orderDirection},
      COALESCE("logIndex", -1) ${orderDirection},
      phase ${orderDirection},
      COALESCE("txHash", '') ${orderDirection},
      "eventId" ${orderDirection}
    LIMIT $6
  `;

  return query<ReplayEventRow>(text, [
    L2_BRIDGE_ADDRESSES,
    TRANSFER_TOPIC0,
    L1_BRIDGE_ADDRESS,
    PRIMARY_L2_BRIDGE_ADDRESS,
    sourceLimit,
    params.limit,
  ]);
}

export async function getReplayEvents(params: ReplayEventQueryParams): Promise<ReplayEventRow[]> {
  const types = params.types && params.types.length > 0 ? params.types : [...DEFAULT_REPLAY_TYPES];
  const chain = params.chain || 'all';
  const lowerAddress = params.address?.toLowerCase() || null;
  const paddedTopic = lowerAddress ? paddedTopicForAddress(lowerAddress) : null;
  const bridgeAddresses = L2_BRIDGE_ADDRESSES;
  const orderDirection = params.order === 'desc' ? 'DESC' : 'ASC';

  if (!lowerAddress && !params.after && !params.until && !params.fromTimestamp && !params.toTimestamp) {
    return getLatestReplayEventsWithoutFilters(params, types, chain, orderDirection);
  }

  const text = `
    WITH events AS (
      SELECT
        'eth_transfer'::text AS event_type,
        'L2'::text AS chain,
        t.timestamp::bigint AS timestamp,
        t.block_number::bigint AS block_number,
        t.transaction_index::int AS transaction_index,
        NULL::int AS log_index,
        0::int AS phase,
        lower(t.hash) AS tx_hash,
        lower(t.to_address) AS address,
        concat('L2:eth_transfer:', lower(t.hash)) AS event_id,
        NULL::text AS event_name,
        NULL::text AS token_address,
        lower(t.from_address) AS from_address,
        lower(t.to_address) AS to_address,
        t.value::text AS amount,
        NULL::text AS raw_data,
        NULL::text AS topic1,
        NULL::text AS topic2,
        (
          lower(t.from_address) = ANY($3::text[])
          OR lower(COALESCE(t.to_address, '')) = ANY($3::text[])
        ) AS bridge_related,
        NULL::text AS bridge_id,
        NULL::text AS direction,
        CASE WHEN t.status THEN 'success' ELSE 'failed' END AS status,
        t.gas_price::text AS gas_price,
        t.gas_limit::text AS gas_limit,
        t.status AS tx_status,
        (t.input IS NOT NULL AND t.input <> '0x') AS is_contract_call,
        t.timestamp::bigint AS sort_timestamp,
        2::int AS chain_order
      FROM transactions t
      WHERE COALESCE(t.value, '0') <> '0'
        AND ($1::text IS NULL OR lower(t.from_address) = $1 OR lower(COALESCE(t.to_address, '')) = $1)

      UNION ALL

      SELECT
        'token_transfer'::text AS event_type,
        'L2'::text AS chain,
        t.timestamp::bigint AS timestamp,
        l.block_number::bigint AS block_number,
        t.transaction_index::int AS transaction_index,
        l.log_index::int AS log_index,
        1::int AS phase,
        lower(l.transaction_hash) AS tx_hash,
        lower(l.address) AS address,
        concat('L2:token_transfer:', lower(l.transaction_hash), ':', l.log_index::text) AS event_id,
        NULL::text AS event_name,
        lower(l.address) AS token_address,
        CASE WHEN l.topic1 IS NOT NULL AND length(l.topic1) = 66 THEN lower('0x' || right(l.topic1, 40)) ELSE NULL END AS from_address,
        CASE WHEN l.topic2 IS NOT NULL AND length(l.topic2) = 66 THEN lower('0x' || right(l.topic2, 40)) ELSE NULL END AS to_address,
        NULL::text AS amount,
        l.data AS raw_data,
        l.topic1,
        l.topic2,
        (
          lower(t.from_address) = ANY($3::text[])
          OR lower(COALESCE(t.to_address, '')) = ANY($3::text[])
        ) AS bridge_related,
        NULL::text AS bridge_id,
        NULL::text AS direction,
        CASE WHEN t.status THEN 'success' ELSE 'failed' END AS status,
        NULL::text AS gas_price,
        NULL::text AS gas_limit,
        t.status AS tx_status,
        false AS is_contract_call,
        t.timestamp::bigint AS sort_timestamp,
        2::int AS chain_order
      FROM logs l
      JOIN transactions t ON t.hash = l.transaction_hash
      WHERE l.topic0 = $2
        AND (
          $1::text IS NULL
          OR l.topic1 = $4
          OR l.topic2 = $4
        )

      UNION ALL

      SELECT
        'bridge_event'::text AS event_type,
        'L1'::text AS chain,
        bd.l1_timestamp::bigint AS timestamp,
        bd.l1_block_number::bigint AS block_number,
        NULL::int AS transaction_index,
        NULL::int AS log_index,
        0::int AS phase,
        lower(bd.l1_tx_hash) AS tx_hash,
        NULLIF($5, '') AS address,
        concat('L1:bridge_event:Deposited:', lower(bd.l1_tx_hash)) AS event_id,
        'Deposited'::text AS event_name,
        lower(bd.token_address) AS token_address,
        lower(bd.from_address) AS from_address,
        lower(bd.to_address) AS to_address,
        bd.amount::text AS amount,
        NULL::text AS raw_data,
        NULL::text AS topic1,
        NULL::text AS topic2,
        true AS bridge_related,
        lower(bd.bridge_id) AS bridge_id,
        bd.direction,
        bd.status,
        NULL::text AS gas_price,
        NULL::text AS gas_limit,
        NULL::boolean AS tx_status,
        false AS is_contract_call,
        bd.l1_timestamp::bigint AS sort_timestamp,
        1::int AS chain_order
      FROM bridge_deposits bd
      WHERE bd.l1_tx_hash IS NOT NULL
        AND bd.l1_timestamp IS NOT NULL
        AND ($1::text IS NULL OR lower(COALESCE(bd.from_address, '')) = $1 OR lower(COALESCE(bd.to_address, '')) = $1)

      UNION ALL

      SELECT
        'bridge_event'::text AS event_type,
        'L2'::text AS chain,
        bd.l2_timestamp::bigint AS timestamp,
        bd.l2_block_number::bigint AS block_number,
        tx.transaction_index::int AS transaction_index,
        NULL::int AS log_index,
        2::int AS phase,
        lower(bd.l2_tx_hash) AS tx_hash,
        lower(COALESCE(tx.to_address, NULLIF($6, ''))) AS address,
        concat('L2:bridge_event:DepositProcessed:', lower(bd.l2_tx_hash)) AS event_id,
        'DepositProcessed'::text AS event_name,
        lower(bd.token_address) AS token_address,
        lower(bd.from_address) AS from_address,
        lower(bd.to_address) AS to_address,
        bd.amount::text AS amount,
        NULL::text AS raw_data,
        NULL::text AS topic1,
        NULL::text AS topic2,
        true AS bridge_related,
        lower(bd.bridge_id) AS bridge_id,
        bd.direction,
        bd.status,
        NULL::text AS gas_price,
        NULL::text AS gas_limit,
        tx.status AS tx_status,
        true AS is_contract_call,
        bd.l2_timestamp::bigint AS sort_timestamp,
        2::int AS chain_order
      FROM bridge_deposits bd
      LEFT JOIN transactions tx ON tx.hash = bd.l2_tx_hash
      WHERE bd.l2_tx_hash IS NOT NULL
        AND bd.l2_timestamp IS NOT NULL
        AND ($1::text IS NULL OR lower(COALESCE(bd.from_address, '')) = $1 OR lower(COALESCE(bd.to_address, '')) = $1)

      UNION ALL

      SELECT
        'bridge_event'::text AS event_type,
        'L2'::text AS chain,
        bw.l2_timestamp::bigint AS timestamp,
        bw.l2_block_number::bigint AS block_number,
        tx.transaction_index::int AS transaction_index,
        NULL::int AS log_index,
        3::int AS phase,
        lower(bw.l2_tx_hash) AS tx_hash,
        lower(COALESCE(tx.to_address, NULLIF($6, ''))) AS address,
        concat('L2:bridge_event:WithdrawalInitiated:', lower(bw.l2_tx_hash)) AS event_id,
        'WithdrawalInitiated'::text AS event_name,
        lower(bw.token_address) AS token_address,
        lower(bw.from_address) AS from_address,
        lower(bw.to_address) AS to_address,
        bw.amount::text AS amount,
        NULL::text AS raw_data,
        NULL::text AS topic1,
        NULL::text AS topic2,
        true AS bridge_related,
        lower(bw.bridge_id) AS bridge_id,
        bw.direction,
        bw.status,
        NULL::text AS gas_price,
        NULL::text AS gas_limit,
        tx.status AS tx_status,
        true AS is_contract_call,
        bw.l2_timestamp::bigint AS sort_timestamp,
        2::int AS chain_order
      FROM bridge_withdrawals bw
      LEFT JOIN transactions tx ON tx.hash = bw.l2_tx_hash
      WHERE bw.l2_tx_hash IS NOT NULL
        AND bw.l2_timestamp IS NOT NULL
        AND ($1::text IS NULL OR lower(COALESCE(bw.from_address, '')) = $1 OR lower(COALESCE(bw.to_address, '')) = $1)

      UNION ALL

      SELECT
        'bridge_event'::text AS event_type,
        'L1'::text AS chain,
        bw.l1_queue_timestamp::bigint AS timestamp,
        bw.l1_queue_block_number::bigint AS block_number,
        NULL::int AS transaction_index,
        NULL::int AS log_index,
        4::int AS phase,
        lower(bw.l1_queue_tx_hash) AS tx_hash,
        NULLIF($5, '') AS address,
        concat('L1:bridge_event:WithdrawalQueued:', lower(bw.l1_queue_tx_hash)) AS event_id,
        'WithdrawalQueued'::text AS event_name,
        lower(bw.token_address) AS token_address,
        lower(bw.from_address) AS from_address,
        lower(bw.to_address) AS to_address,
        bw.amount::text AS amount,
        NULL::text AS raw_data,
        NULL::text AS topic1,
        NULL::text AS topic2,
        true AS bridge_related,
        lower(bw.bridge_id) AS bridge_id,
        bw.direction,
        bw.status,
        NULL::text AS gas_price,
        NULL::text AS gas_limit,
        NULL::boolean AS tx_status,
        false AS is_contract_call,
        bw.l1_queue_timestamp::bigint AS sort_timestamp,
        1::int AS chain_order
      FROM bridge_withdrawals bw
      WHERE bw.l1_queue_tx_hash IS NOT NULL
        AND bw.l1_queue_timestamp IS NOT NULL
        AND ($1::text IS NULL OR lower(COALESCE(bw.from_address, '')) = $1 OR lower(COALESCE(bw.to_address, '')) = $1)

      UNION ALL

      SELECT
        'bridge_event'::text AS event_type,
        'L1'::text AS chain,
        bw.l1_finalization_timestamp::bigint AS timestamp,
        bw.l1_finalization_block_number::bigint AS block_number,
        NULL::int AS transaction_index,
        NULL::int AS log_index,
        5::int AS phase,
        lower(bw.l1_finalization_tx_hash) AS tx_hash,
        NULLIF($5, '') AS address,
        concat('L1:bridge_event:WithdrawalFinalized:', lower(bw.l1_finalization_tx_hash)) AS event_id,
        'WithdrawalFinalized'::text AS event_name,
        lower(bw.token_address) AS token_address,
        lower(bw.from_address) AS from_address,
        lower(bw.to_address) AS to_address,
        bw.amount::text AS amount,
        NULL::text AS raw_data,
        NULL::text AS topic1,
        NULL::text AS topic2,
        true AS bridge_related,
        lower(bw.bridge_id) AS bridge_id,
        bw.direction,
        bw.status,
        NULL::text AS gas_price,
        NULL::text AS gas_limit,
        NULL::boolean AS tx_status,
        false AS is_contract_call,
        bw.l1_finalization_timestamp::bigint AS sort_timestamp,
        1::int AS chain_order
      FROM bridge_withdrawals bw
      WHERE bw.l1_finalization_tx_hash IS NOT NULL
        AND bw.l1_finalization_timestamp IS NOT NULL
        AND ($1::text IS NULL OR lower(COALESCE(bw.from_address, '')) = $1 OR lower(COALESCE(bw.to_address, '')) = $1)
    )
    SELECT
      event_type AS "eventType",
      chain,
      timestamp,
      block_number AS "blockNumber",
      transaction_index AS "transactionIndex",
      log_index AS "logIndex",
      phase,
      tx_hash AS "txHash",
      address,
      event_id AS "eventId",
      event_name AS "eventName",
      token_address AS "tokenAddress",
      from_address AS "fromAddress",
      to_address AS "toAddress",
      amount,
      raw_data AS "rawData",
      topic1,
      topic2,
      bridge_related AS "bridgeRelated",
      bridge_id AS "bridgeId",
      direction,
      status,
      gas_price AS "gasPrice",
      gas_limit AS "gasLimit",
      tx_status AS "txStatus",
      is_contract_call AS "isContractCall",
      sort_timestamp AS "sortTimestamp",
      chain_order AS "chainOrder"
    FROM events
    WHERE event_type = ANY($7::text[])
      AND ($8::text = 'all' OR chain = $8)
      AND ($17::bigint IS NULL OR sort_timestamp >= $17)
      AND ($18::bigint IS NULL OR sort_timestamp <= $18)
      AND (
        $9::bigint IS NULL OR
        sort_timestamp > $9 OR (
          sort_timestamp = $9 AND (
            chain_order > $10 OR (
              chain_order = $10 AND (
                block_number > $11 OR (
                  block_number = $11 AND (
                    COALESCE(transaction_index, -1) > $12 OR (
                      COALESCE(transaction_index, -1) = $12 AND (
                        COALESCE(log_index, -1) > $13 OR (
                          COALESCE(log_index, -1) = $13 AND (
                            phase > $14 OR (
                              phase = $14 AND (
                                COALESCE(tx_hash, '') > $15 OR (
                                  COALESCE(tx_hash, '') = $15 AND event_id > $16
                                )
                              )
                            )
                          )
                        )
                      )
                    )
                  )
                )
              )
            )
          )
        )
      )
      AND (
        $19::bigint IS NULL OR
        sort_timestamp < $19 OR (
          sort_timestamp = $19 AND (
            chain_order < $20 OR (
              chain_order = $20 AND (
                block_number < $21 OR (
                  block_number = $21 AND (
                    COALESCE(transaction_index, -1) < $22 OR (
                      COALESCE(transaction_index, -1) = $22 AND (
                        COALESCE(log_index, -1) < $23 OR (
                          COALESCE(log_index, -1) = $23 AND (
                            phase < $24 OR (
                              phase = $24 AND (
                                COALESCE(tx_hash, '') < $25 OR (
                                  COALESCE(tx_hash, '') = $25 AND event_id <= $26
                                )
                              )
                            )
                          )
                        )
                      )
                    )
                  )
                )
              )
            )
          )
        )
      )
    ORDER BY
      sort_timestamp ${orderDirection},
      chain_order ${orderDirection},
      block_number ${orderDirection},
      COALESCE(transaction_index, -1) ${orderDirection},
      COALESCE(log_index, -1) ${orderDirection},
      phase ${orderDirection},
      COALESCE(tx_hash, '') ${orderDirection},
      event_id ${orderDirection}
    LIMIT $27
  `;

  const rows = await query<ReplayEventRow>(text, [
    lowerAddress,
    TRANSFER_TOPIC0,
    bridgeAddresses,
    paddedTopic,
    L1_BRIDGE_ADDRESS,
    PRIMARY_L2_BRIDGE_ADDRESS,
    types,
    chain,
    params.after?.timestamp ?? null,
    params.after?.chainOrder ?? null,
    params.after?.blockNumber ?? null,
    params.after?.transactionIndex ?? null,
    params.after?.logIndex ?? null,
    params.after?.phase ?? null,
    params.after?.txHash ?? null,
    params.after?.eventId ?? null,
    params.fromTimestamp ?? null,
    params.toTimestamp ?? null,
    params.until?.timestamp ?? null,
    params.until?.chainOrder ?? null,
    params.until?.blockNumber ?? null,
    params.until?.transactionIndex ?? null,
    params.until?.logIndex ?? null,
    params.until?.phase ?? null,
    params.until?.txHash ?? null,
    params.until?.eventId ?? null,
    params.limit,
  ]);

  return rows.map((row) => ({
    ...row,
    txHash: row.txHash || null,
    address: row.address || null,
    tokenAddress: row.tokenAddress || null,
    fromAddress: row.fromAddress || null,
    toAddress: row.toAddress || null,
    amount: row.amount || null,
    rawData: row.rawData || null,
    topic1: row.topic1 || null,
    topic2: row.topic2 || null,
    bridgeId: row.bridgeId || null,
  }));
}

export async function getReplayHead(params: Omit<ReplayEventQueryParams, 'limit' | 'after' | 'until'>): Promise<ReplayEventRow | null> {
  if (params.fromTimestamp === undefined || params.fromTimestamp === null) {
    const latestRows = await getReplayEvents({
      ...params,
      fromTimestamp: null,
      limit: 1,
      after: null,
      until: null,
      order: 'desc',
    });

    if (latestRows.length > 0) {
      return latestRows[0];
    }
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const searchWindows = params.fromTimestamp !== undefined && params.fromTimestamp !== null
    ? [params.fromTimestamp]
    : [nowSeconds - 86400, nowSeconds - 7 * 86400, nowSeconds - 30 * 86400, null];

  for (const fromTimestamp of searchWindows) {
    const rows = await getReplayEvents({
      ...params,
      fromTimestamp,
      limit: 1,
      after: null,
      until: null,
      order: 'desc',
    });

    if (rows.length > 0) {
      return rows[0];
    }
  }

  return null;
}
