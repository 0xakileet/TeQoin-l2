import { Request, Response, Router } from 'express';
import { replayLimiter, strictLimiter } from '../middleware/rate-limit';
import {
  decodeReplayCursor,
  encodeReplayCursor,
  getReplayHead,
  getReplayEvents,
  ReplayChain,
  ReplayCursorParts,
  ReplayEventRow,
  ReplayEventType,
} from '../../database/queries/events';
import logger from '../../utils/logger';

const router = Router();

interface ReplayAPIEvent {
  type: 'bridge_event' | 'token_transfer' | 'eth_transfer';
  chain: 'L1' | 'L2';
  eventId: string;
  cursor: string;
  blockNumber: string;
  txHash: string | null;
  transactionIndex: number | null;
  logIndex: number | null;
  address: string | null;
  timestamp: string;
  payload: Record<string, unknown>;
}

const ALLOWED_TYPES: ReplayEventType[] = ['bridge_event', 'token_transfer', 'eth_transfer'];
const ALLOWED_CHAINS: ReplayChain[] = ['L1', 'L2', 'all'];

function parseLimit(value: string | undefined, bulk: boolean = false): number {
  if (value === 'all') {
    return bulk ? 5000 : 500;
  }

  const parsed = Number.parseInt(value || '200', 10);
  if (Number.isNaN(parsed) || parsed <= 0) return 200;
  return Math.min(parsed, bulk ? 5000 : 500);
}

function parseTypes(value: string | undefined): ReplayEventType[] {
  if (!value) return [...ALLOWED_TYPES];
  const requested = value.split(',').map((entry) => entry.trim()).filter(Boolean) as ReplayEventType[];
  const filtered = requested.filter((entry) => ALLOWED_TYPES.includes(entry));
  return filtered.length > 0 ? filtered : [...ALLOWED_TYPES];
}

function parseChain(value: string | undefined): ReplayChain {
  if (!value) return 'all';
  return ALLOWED_CHAINS.includes(value as ReplayChain) ? (value as ReplayChain) : 'all';
}

function parseOrder(value: string | undefined, hasAfterCursor: boolean): 'asc' | 'desc' {
  if (!value) {
    return hasAfterCursor ? 'asc' : 'desc';
  }

  const normalized = value.toLowerCase();
  if (normalized === 'asc' || normalized === 'oldest' || normalized === 'oldest_first') {
    return 'asc';
  }

  return 'desc';
}

function parseTimestamp(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed) || parsed < 0) {
    throw new Error('Invalid timestamp');
  }
  return parsed;
}

function decodeTransferAmount(data: string | null): string | null {
  if (!data || data === '0x') return null;
  try {
    return BigInt(data).toString();
  } catch {
    return null;
  }
}

function buildCursorParts(row: ReplayEventRow): ReplayCursorParts {
  return {
    timestamp: Number(row.sortTimestamp),
    chainOrder: row.chainOrder,
    blockNumber: Number(row.blockNumber),
    transactionIndex: row.transactionIndex ?? -1,
    logIndex: row.logIndex ?? -1,
    phase: row.phase,
    txHash: row.txHash || '',
    eventId: row.eventId,
  };
}

function serializeReplayEvent(row: ReplayEventRow): ReplayAPIEvent {
  const cursor = encodeReplayCursor(buildCursorParts(row));

  if (row.eventType === 'token_transfer') {
    return {
      type: 'token_transfer',
      chain: row.chain,
      eventId: row.eventId,
      cursor,
      blockNumber: row.blockNumber.toString(),
      txHash: row.txHash,
      transactionIndex: row.transactionIndex,
      logIndex: row.logIndex,
      address: row.address,
      timestamp: row.timestamp.toString(),
      payload: {
        token: row.tokenAddress,
        from: row.fromAddress,
        to: row.toAddress,
        value: decodeTransferAmount(row.rawData),
        bridgeRelated: row.bridgeRelated,
      },
    };
  }

  if (row.eventType === 'eth_transfer') {
    return {
      type: 'eth_transfer',
      chain: row.chain,
      eventId: row.eventId,
      cursor,
      blockNumber: row.blockNumber.toString(),
      txHash: row.txHash,
      transactionIndex: row.transactionIndex,
      logIndex: row.logIndex,
      address: row.address,
      timestamp: row.timestamp.toString(),
      payload: {
        from: row.fromAddress,
        to: row.toAddress,
        value: row.amount,
        gasPrice: row.gasPrice,
        gasLimit: row.gasLimit,
        status: row.txStatus === true ? 'success' : row.txStatus === false ? 'failed' : 'unknown',
        isContractCall: row.isContractCall,
        bridgeRelated: row.bridgeRelated,
      },
    };
  }

  return {
    type: 'bridge_event',
    chain: row.chain,
    eventId: row.eventId,
    cursor,
    blockNumber: row.blockNumber.toString(),
    txHash: row.txHash,
    transactionIndex: row.transactionIndex,
    logIndex: row.logIndex,
    address: row.address,
    timestamp: row.timestamp.toString(),
    payload: {
      eventName: row.eventName,
      bridgeId: row.bridgeId,
      direction: row.direction,
      status: row.status,
      token: row.tokenAddress,
      from: row.fromAddress,
      to: row.toAddress,
      amount: row.amount,
    },
  };
}

async function handleHeadRequest(req: Request, res: Response): Promise<Response> {
  try {
    const address = req.query.address as string | undefined;
    if (address && !/^0x[a-fA-F0-9]{40}$/.test(address)) {
      return res.status(400).json({ success: false, error: 'Invalid address format' });
    }

    const fromTimestamp = parseTimestamp(req.query.fromTimestamp as string | undefined);
    const toTimestamp = parseTimestamp(req.query.toTimestamp as string | undefined);
    const types = parseTypes(req.query.types as string | undefined);
    const chain = parseChain(req.query.chain as string | undefined);

    const row = await getReplayHead({
      address: address?.toLowerCase(),
      types,
      chain,
      fromTimestamp,
      toTimestamp,
    });

    const event = row ? serializeReplayEvent(row) : null;

    return res.json({
      success: true,
      data: event,
      meta: {
        chain,
        types,
        address: address?.toLowerCase() || null,
        fromTimestamp,
        toTimestamp,
        latestCursor: event?.cursor || null,
        latestEventId: event?.eventId || null,
      },
    });
  } catch (error: any) {
    logger.error('Error fetching event replay head', { error: error.message });
    return res.status(500).json({ success: false, error: 'Failed to fetch event replay head' });
  }
}

/**
 * GET /api/v1/events/replay
 * Replay websocket-style events using a durable cursor from indexed data.
 */
router.get('/replay', replayLimiter, async (req: Request, res: Response) => {
  try {
    const address = req.query.address as string | undefined;
    if (address && !/^0x[a-fA-F0-9]{40}$/.test(address)) {
      return res.status(400).json({ success: false, error: 'Invalid address format' });
    }

    const after = req.query.after as string | undefined;
    let decodedCursor: ReplayCursorParts | null = null;
    if (after) {
      try {
        decodedCursor = decodeReplayCursor(after);
      } catch {
        return res.status(400).json({ success: false, error: 'Invalid replay cursor' });
      }
    }

    const until = req.query.until as string | undefined;
    let untilCursor: ReplayCursorParts | null = null;
    if (until) {
      try {
        untilCursor = decodeReplayCursor(until);
      } catch {
        return res.status(400).json({ success: false, error: 'Invalid until cursor' });
      }
    }

    const fromTimestamp = parseTimestamp(req.query.fromTimestamp as string | undefined);
    const toTimestamp = parseTimestamp(req.query.toTimestamp as string | undefined);
    const bulk = req.query.bulk === 'true';
    const limit = parseLimit(req.query.limit as string | undefined, bulk);
    const types = parseTypes(req.query.types as string | undefined);
    const chain = parseChain(req.query.chain as string | undefined);
    const order = parseOrder(req.query.order as string | undefined, Boolean(decodedCursor));

    const rows = await getReplayEvents({
      address: address?.toLowerCase(),
      types,
      chain,
      limit,
      after: decodedCursor,
      until: untilCursor,
      fromTimestamp,
      toTimestamp,
      order,
    });

    const events = rows.map(serializeReplayEvent);
    const nextCursor = rows.length > 0 ? encodeReplayCursor(buildCursorParts(rows[rows.length - 1])) : null;
    const reachedUntil = Boolean(until && nextCursor === until);

    return res.json({
      success: true,
      data: events,
      meta: {
        limit,
        count: events.length,
        chain,
        types,
        order,
        address: address?.toLowerCase() || null,
        fromTimestamp,
        toTimestamp,
        nextCursor,
        untilCursor: until || null,
        reachedUntil,
        hasMore: events.length === limit && !reachedUntil,
        bulk,
      },
    });
  } catch (error: any) {
    logger.error('Error replaying websocket events', { error: error.message });
    return res.status(500).json({ success: false, error: 'Failed to replay events' });
  }
});

/**
 * GET /api/v1/events/head
 * Return the latest replay cursor for a stream/filter, so consumers can define x -> y gaps.
 */
router.get('/head', strictLimiter, handleHeadRequest);
router.get('/status', strictLimiter, handleHeadRequest);

export default router;
