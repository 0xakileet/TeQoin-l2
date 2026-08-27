import { query } from '../connection';

export const DEFAULT_TEQOIN_FAUCET_ADDRESS = '0xc19813c768ef259c3d2b0180062813ead54c9ac2';
export const FAUCET_CLAIMED_TOPIC = '0x1d0ceb886b2662727559d4511e1fd2af552727584e3dcc5d6892fed95c56b599';

export interface FaucetClaimRow {
  recipient: string;
  token: string;
  amount: string;
  txHash: string;
  block: string;
  when: string;
  status: 'success' | 'failed' | 'unknown';
  nextClaimAt: string;
  operator: string;
  logIndex: number;
  transactionIndex: number;
}

interface FaucetClaimLogRow {
  tx_hash: string;
  block_number: string;
  transaction_index: number;
  tx_status: boolean | null;
  topic1: string;
  topic2: string;
  topic3: string;
  data: string;
  log_index: number;
}

export interface FaucetClaimQueryOptions {
  faucetAddress?: string;
  recipient?: string;
  token?: string;
  limit?: number;
  offset?: number;
  order?: 'asc' | 'desc';
}

function topicToAddress(topic: string | null | undefined): string {
  if (!topic || !topic.startsWith('0x') || topic.length !== 66) return '0x0000000000000000000000000000000000000000';
  return `0x${topic.slice(-40)}`.toLowerCase();
}

function decodeUint256Words(data: string): string[] {
  const normalized = data?.startsWith('0x') ? data.slice(2) : data || '';
  const words: string[] = [];

  for (let i = 0; i + 64 <= normalized.length; i += 64) {
    words.push(BigInt(`0x${normalized.slice(i, i + 64)}`).toString());
  }

  return words;
}

function normalizeAddress(address: string | undefined, fallback: string): string {
  return (address || fallback).trim().toLowerCase();
}

function rowToFaucetClaim(row: FaucetClaimLogRow): FaucetClaimRow {
  const [amount = '0', claimedAt = '0', nextClaimAt = '0'] = decodeUint256Words(row.data);

  return {
    recipient: topicToAddress(row.topic2),
    token: topicToAddress(row.topic3),
    amount,
    txHash: row.tx_hash,
    block: row.block_number,
    when: claimedAt,
    status: row.tx_status === true ? 'success' : row.tx_status === false ? 'failed' : 'unknown',
    nextClaimAt,
    operator: topicToAddress(row.topic1),
    logIndex: row.log_index,
    transactionIndex: row.transaction_index,
  };
}

export async function getFaucetClaims(options: FaucetClaimQueryOptions = {}): Promise<FaucetClaimRow[]> {
  const faucetAddress = normalizeAddress(options.faucetAddress, DEFAULT_TEQOIN_FAUCET_ADDRESS);
  const recipient = options.recipient?.trim().toLowerCase() || null;
  const token = options.token?.trim().toLowerCase() || null;
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);
  const offset = Math.max(options.offset ?? 0, 0);
  const order = options.order === 'asc' ? 'ASC' : 'DESC';

  const filters = ['lower(l.address) = $1', 'l.topic0 = $2'];
  const params: Array<string | number> = [faucetAddress, FAUCET_CLAIMED_TOPIC];

  if (recipient) {
    params.push(`0x${recipient.replace(/^0x/, '').padStart(64, '0')}`);
    filters.push(`lower(l.topic2) = $${params.length}`);
  }

  if (token) {
    params.push(`0x${token.replace(/^0x/, '').padStart(64, '0')}`);
    filters.push(`lower(l.topic3) = $${params.length}`);
  }

  params.push(limit, offset);
  const limitParam = params.length - 1;
  const offsetParam = params.length;

  const text = `
    SELECT
      lower(l.transaction_hash) AS tx_hash,
      l.block_number::text AS block_number,
      t.transaction_index::int AS transaction_index,
      t.status AS tx_status,
      lower(l.topic1) AS topic1,
      lower(l.topic2) AS topic2,
      lower(l.topic3) AS topic3,
      l.data,
      l.log_index::int AS log_index
    FROM logs l
    JOIN transactions t ON t.hash = l.transaction_hash
    WHERE ${filters.join(' AND ')}
    ORDER BY l.block_number ${order}, t.transaction_index ${order}, l.log_index ${order}
    LIMIT $${limitParam} OFFSET $${offsetParam}
  `;

  const rows = await query<FaucetClaimLogRow>(text, params);
  return rows.map(rowToFaucetClaim);
}
