import { ethers } from 'ethers';
import http from 'http';
import https from 'https';
import { logger } from './utils/logger';

const WS = require('ws');
const WebSocketServer = WS.WebSocketServer as any;
const WebSocket = WS as any;

const EVENT_GATEWAY_PORT = Number.parseInt(process.env.EVENT_GATEWAY_PORT || '3020', 10);
const EVENT_GATEWAY_CHECKPOINT_INTERVAL_MS = Number.parseInt(
  process.env.EVENT_GATEWAY_CHECKPOINT_INTERVAL_MS || '10000',
  10
);
const INDEXER_API_URL = (process.env.EVENT_GATEWAY_INDEXER_API_URL || 'http://127.0.0.1:3001').replace(/\/$/, '');
const L1_RPC_URL = process.env.L1_RPC_URL || '';
const L2_RPC_URL = process.env.L2_RPC_URL || 'http://127.0.0.1:8545';
const L2_BRIDGE_ADDRESS = process.env.L2_BRIDGE_ADDRESS?.toLowerCase() || '';
const L1_BRIDGE_ADDRESS = process.env.L1_DIAMOND_ADDRESS?.toLowerCase() || '';
const L2_MAX_BLOCK_RANGE = Number.parseInt(process.env.EVENT_GATEWAY_L2_MAX_BLOCK_RANGE || '25', 10);
const L2_MAX_CATCHUP_BLOCKS = Number.parseInt(process.env.EVENT_GATEWAY_L2_MAX_CATCHUP_BLOCKS || '100', 10);
const L2_NATIVE_MAX_BLOCKS_PER_POLL = Number.parseInt(process.env.EVENT_GATEWAY_L2_NATIVE_MAX_BLOCKS_PER_POLL || '25', 10);

const TRANSFER_TOPIC = ethers.id('Transfer(address,address,uint256)');

const BRIDGE_EVENTS = [
  'event DepositProcessed(bytes32 indexed depositId,address indexed token,address indexed recipient,uint256 amount)',
  'event WithdrawalInitiated(bytes32 indexed withdrawalId,address indexed token,address indexed from,address to,uint256 amount,uint256 nonce)',
  'event WithdrawalCancelled(bytes32 indexed withdrawalId,address indexed user,uint256 amount)',
  'event Deposited(bytes32 indexed depositId,address indexed token,address indexed from,address to,uint256 amount,uint256 nonce)',
  'event WithdrawalQueued(bytes32 indexed withdrawalId,address indexed token,address indexed to,uint256 amount,uint256 timestamp)',
  'event WithdrawalFinalized(bytes32 indexed withdrawalId,address indexed to,uint256 amount)',
  'event WithdrawalChallenged(bytes32 indexed withdrawalId,address indexed challenger)',
  'event DepositFinalized(address indexed l1Token,address indexed l2Token,address indexed to,uint256 amount,uint256 l1DepositNonce)',
] as const;

interface GatewayEvent {
  type: string;
  chain: 'L1' | 'L2';
  eventId?: string;
  cursor?: string;
  streamSequence?: string;
  previousCursor?: string | null;
  gatewaySessionId?: string;
  blockNumber?: number;
  txHash?: string;
  transactionIndex?: number;
  logIndex?: number;
  address?: string;
  payload: Record<string, unknown>;
  timestamp: string;
}

const bridgeInterface = new ethers.Interface(BRIDGE_EVENTS as unknown as string[]);
const transferInterface = new ethers.Interface([
  'event Transfer(address indexed from,address indexed to,uint256 value)',
]);
const wss = new WebSocketServer({ port: EVENT_GATEWAY_PORT });
const l2RpcProvider = new ethers.JsonRpcProvider(L2_RPC_URL);
const l1RpcProvider = L1_RPC_URL ? new ethers.JsonRpcProvider(L1_RPC_URL) : null;
const recentEventIds = new Set<string>();
const blockTimestampCache = new Map<string, number>();
let nativeTransferPollTimer: NodeJS.Timeout | null = null;
let lastProcessedL2Block: number | null = null;
let lastProcessedL1BridgeBlock: number | null = null;
let isPollingL2 = false;
let isPollingL1 = false;
let checkpointTimer: NodeJS.Timeout | null = null;
let streamSequence = 0n;
let lastBroadcastCursor: string | null = null;
const gatewaySessionId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

function rememberEvent(eventId: string): boolean {
  if (recentEventIds.has(eventId)) {
    return false;
  }

  recentEventIds.add(eventId);

  if (recentEventIds.size > 20000) {
    const oldest = recentEventIds.values().next().value;
    if (oldest) {
      recentEventIds.delete(oldest);
    }
  }

  return true;
}

function getLogIndex(log: ethers.Log): number {
  return Number((log as any).index ?? (log as any).logIndex ?? 0);
}

function getTransactionIndex(log: ethers.Log): number | undefined {
  const txIndex = (log as any).transactionIndex;
  if (txIndex === undefined || txIndex === null) {
    return undefined;
  }

  return Number(txIndex);
}

function buildEventId(parts: Array<string | number | undefined | null>): string {
  return parts
    .filter((part) => part !== undefined && part !== null && part !== '')
    .join(':');
}

function chainOrder(chain: 'L1' | 'L2'): number {
  return chain === 'L1' ? 1 : 2;
}

function bridgePhase(chain: 'L1' | 'L2', eventName: string): number {
  if (chain === 'L1' && eventName === 'Deposited') return 0;
  if (chain === 'L2' && eventName === 'DepositProcessed') return 2;
  if (chain === 'L2' && eventName === 'WithdrawalInitiated') return 3;
  if (chain === 'L1' && eventName === 'WithdrawalQueued') return 4;
  if (chain === 'L1' && eventName === 'WithdrawalFinalized') return 5;
  return chain === 'L1' ? 0 : 2;
}

function buildCursor(parts: {
  timestamp: number;
  chain: 'L1' | 'L2';
  blockNumber: number;
  transactionIndex?: number | null;
  logIndex?: number | null;
  phase: number;
  txHash?: string | null;
  eventId: string;
}): string {
  return Buffer.from(JSON.stringify({
    timestamp: parts.timestamp,
    chainOrder: chainOrder(parts.chain),
    blockNumber: parts.blockNumber,
    transactionIndex: parts.transactionIndex ?? -1,
    logIndex: parts.logIndex ?? -1,
    phase: parts.phase,
    txHash: parts.txHash?.toLowerCase() || '',
    eventId: parts.eventId,
  }), 'utf8').toString('base64url');
}

async function getBlockTimestamp(provider: ethers.JsonRpcProvider, chain: 'L1' | 'L2', blockNumber: number): Promise<number> {
  const key = `${chain}:${blockNumber}`;
  const cached = blockTimestampCache.get(key);
  if (cached !== undefined) {
    return cached;
  }

  const block = await provider.getBlock(blockNumber);
  const timestamp = Number(block?.timestamp || Math.floor(Date.now() / 1000));
  blockTimestampCache.set(key, timestamp);

  if (blockTimestampCache.size > 10000) {
    const oldest = blockTimestampCache.keys().next().value;
    if (oldest) {
      blockTimestampCache.delete(oldest);
    }
  }

  return timestamp;
}

function broadcast(event: GatewayEvent): void {
  const eventWithContinuity: GatewayEvent = { ...event };
  if (event.cursor) {
    streamSequence += 1n;
    eventWithContinuity.streamSequence = streamSequence.toString();
    eventWithContinuity.previousCursor = lastBroadcastCursor;
    eventWithContinuity.gatewaySessionId = gatewaySessionId;
    lastBroadcastCursor = event.cursor;
  }

  const message = JSON.stringify(eventWithContinuity, (_k, value) =>
    typeof value === 'bigint' ? value.toString() : value
  );

  wss.clients.forEach((client: any) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(message);
    }
  });
}

function getJson(url: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const client = parsed.protocol === 'https:' ? https : http;
    const request = client.get(parsed, { timeout: 5000 }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
      });
      response.on('end', () => {
        if ((response.statusCode || 500) >= 400) {
          reject(new Error(`HTTP ${response.statusCode}: ${body.slice(0, 200)}`));
          return;
        }

        try {
          resolve(JSON.parse(body));
        } catch (error: any) {
          reject(new Error(`Invalid JSON: ${error.message}`));
        }
      });
    });

    request.on('timeout', () => {
      request.destroy(new Error('request timeout'));
    });
    request.on('error', reject);
  });
}

async function getReplayHeadCursor(): Promise<{ cursor: string | null; eventId: string | null } | null> {
  try {
    const response = await getJson(`${INDEXER_API_URL}/api/v1/events/head?chain=all&types=bridge_event,token_transfer,eth_transfer`);
    return {
      cursor: response?.meta?.latestCursor || response?.data?.cursor || null,
      eventId: response?.meta?.latestEventId || response?.data?.eventId || null,
    };
  } catch (error: any) {
    logger.warn('[EVENT-GATEWAY] Failed to fetch replay head cursor', {
      indexerApiUrl: INDEXER_API_URL,
      error: error.message,
    });
    return null;
  }
}

async function sendGatewayStatus(ws: any, status: 'connected' | 'checkpoint'): Promise<void> {
  const replayHead = await getReplayHeadCursor();
  ws.send(
    JSON.stringify({
      type: 'gateway_status',
      status,
      chain: 'L2',
      streams: ['token_transfer', 'eth_transfer', 'bridge_event'],
      upstreamChains: ['L2', ...(l1RpcProvider ? ['L1'] : [])],
      gatewaySessionId,
      streamSequence: streamSequence.toString(),
      lastBroadcastCursor,
      latestReplayCursor: replayHead?.cursor || null,
      latestReplayEventId: replayHead?.eventId || null,
      replayApi: `${INDEXER_API_URL}/api/v1/events/replay`,
      recoveryFlow: 'If latest saved cursor is behind latestReplayCursor, call replayApi with ?after=<savedCursor>&until=<latestReplayCursor>&order=asc&bulk=true.',
      timestamp: new Date().toISOString(),
    })
  );
}

function broadcastCheckpoint(): void {
  wss.clients.forEach((client: any) => {
    if (client.readyState === WebSocket.OPEN) {
      sendGatewayStatus(client, 'checkpoint').catch((error) => {
        logger.warn('[EVENT-GATEWAY] Failed to send checkpoint', { error: error.message });
      });
    }
  });
}

async function handleTransferLog(chain: 'L1' | 'L2', log: ethers.Log, bridgeRelated: boolean): Promise<void> {
  try {
    const parsed = transferInterface.parseLog({ topics: log.topics, data: log.data });

    if (!parsed) return;

    const logIndex = getLogIndex(log);
    const transactionIndex = getTransactionIndex(log);
    const eventId = buildEventId([chain, 'token_transfer', log.transactionHash.toLowerCase(), logIndex]);
    const provider = chain === 'L1' ? l1RpcProvider : l2RpcProvider;
    const timestamp = provider
      ? await getBlockTimestamp(provider, chain, Number(log.blockNumber))
      : Math.floor(Date.now() / 1000);

    if (!rememberEvent(eventId)) {
      return;
    }

    broadcast({
      type: 'token_transfer',
      chain,
      eventId,
      cursor: buildCursor({
        timestamp,
        chain,
        blockNumber: Number(log.blockNumber),
        transactionIndex,
        logIndex,
        phase: 1,
        txHash: log.transactionHash.toLowerCase(),
        eventId,
      }),
      blockNumber: Number(log.blockNumber),
      txHash: log.transactionHash,
      transactionIndex,
      logIndex,
      address: log.address,
      payload: {
        token: log.address.toLowerCase(),
        from: String(parsed.args.from).toLowerCase(),
        to: String(parsed.args.to).toLowerCase(),
        value: parsed.args.value,
        bridgeRelated,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    logger.debug('Failed to decode transfer log', { error: error.message });
  }
}

async function handleBridgeLog(chain: 'L1' | 'L2', log: ethers.Log): Promise<void> {
  try {
    const parsed = bridgeInterface.parseLog({ topics: log.topics, data: log.data });
    if (!parsed) return;

    const logIndex = getLogIndex(log);
    const transactionIndex = getTransactionIndex(log);
    // Keep bridge event IDs byte-for-byte compatible with /api/v1/events/replay cursors.
    // The replay API models bridge lifecycle rows, not raw log rows, so bridge IDs do
    // not include logIndex even though the live gateway decoded the event from a log.
    const eventId = buildEventId([chain, 'bridge_event', parsed.name, log.transactionHash.toLowerCase()]);
    const provider = chain === 'L1' ? l1RpcProvider : l2RpcProvider;
    const timestamp = provider
      ? await getBlockTimestamp(provider, chain, Number(log.blockNumber))
      : Math.floor(Date.now() / 1000);

    if (!rememberEvent(eventId)) {
      return;
    }

    const payload: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed.args.toObject())) {
      payload[key] = value;
    }

    broadcast({
      type: 'bridge_event',
      chain,
      eventId,
      cursor: buildCursor({
        timestamp,
        chain,
        blockNumber: Number(log.blockNumber),
        transactionIndex,
        logIndex: null,
        phase: bridgePhase(chain, parsed.name),
        txHash: log.transactionHash.toLowerCase(),
        eventId,
      }),
      blockNumber: Number(log.blockNumber),
      txHash: log.transactionHash,
      transactionIndex,
      logIndex,
      address: log.address,
      payload: {
        eventName: parsed.name,
        ...payload,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    logger.debug('Failed to decode bridge log', { error: error.message });
  }
}

async function handleL2Block(blockNumber: number): Promise<void> {
  try {
    const block = await l2RpcProvider.getBlock(blockNumber, true);

    if (!block || !block.transactions.length) {
      return;
    }

    const transactions = block.transactions as unknown as readonly any[];

    for (const txOrHash of transactions) {
      const txResponse = typeof txOrHash === 'string'
        ? await l2RpcProvider.getTransaction(txOrHash)
        : txOrHash;

      if (!txResponse) {
        continue;
      }

      if (!txResponse.value || txResponse.value <= 0n) {
        continue;
      }

      let receipt: ethers.TransactionReceipt | null = null;
      try {
        receipt = await l2RpcProvider.getTransactionReceipt(txResponse.hash);
      } catch (error: any) {
        logger.debug('Failed to fetch L2 receipt for native transfer', {
          txHash: txResponse.hash,
          error: error.message,
        });
      }

      const eventId = buildEventId(['L2', 'eth_transfer', txResponse.hash.toLowerCase()]);
      if (!rememberEvent(eventId)) {
        continue;
      }

      broadcast({
        type: 'eth_transfer',
        chain: 'L2',
        eventId,
        cursor: buildCursor({
          timestamp: Number(block.timestamp),
          chain: 'L2',
          blockNumber,
          transactionIndex: receipt?.index ?? undefined,
          logIndex: null,
          phase: 0,
          txHash: txResponse.hash.toLowerCase(),
          eventId,
        }),
        blockNumber,
        txHash: txResponse.hash,
        transactionIndex: receipt?.index ?? undefined,
        address: txResponse.to?.toLowerCase() || undefined,
        payload: {
          from: txResponse.from?.toLowerCase(),
          to: txResponse.to?.toLowerCase() || null,
          value: txResponse.value,
          gasPrice: txResponse.gasPrice ?? null,
          gasLimit: txResponse.gasLimit ?? null,
          status: receipt?.status === 1 ? 'success' : receipt?.status === 0 ? 'failed' : 'pending',
          isContractCall: !!txResponse.data && txResponse.data !== '0x',
          bridgeRelated:
            (txResponse.to?.toLowerCase() || '') === L2_BRIDGE_ADDRESS ||
            (txResponse.from?.toLowerCase() || '') === L2_BRIDGE_ADDRESS,
        },
        timestamp: new Date().toISOString(),
      });
      logger.info('[EVENT-GATEWAY] Emitted native transfer event', {
        txHash: txResponse.hash,
        blockNumber,
        from: txResponse.from?.toLowerCase(),
        to: txResponse.to?.toLowerCase() || null,
        value: txResponse.value.toString(),
      });
    }
  } catch (error: any) {
    logger.error('[EVENT-GATEWAY] Failed to process L2 block for native transfers', {
      blockNumber,
      error: error.message,
    });
  }
}

async function pollL2Events(): Promise<void> {
  if (isPollingL2) {
    logger.warn('[EVENT-GATEWAY] Skipping overlapping L2 poll');
    return;
  }

  isPollingL2 = true;
  try {
    const latestBlock = await l2RpcProvider.getBlockNumber();

    if (lastProcessedL2Block === null) {
      lastProcessedL2Block = latestBlock;
      return;
    }

    if (latestBlock <= lastProcessedL2Block) {
      return;
    }

    const backlog = latestBlock - lastProcessedL2Block;
    if (backlog > L2_MAX_CATCHUP_BLOCKS) {
      const oldLastProcessed = lastProcessedL2Block;
      lastProcessedL2Block = Math.max(0, latestBlock - L2_MAX_CATCHUP_BLOCKS);
      logger.warn('[EVENT-GATEWAY] L2 event backlog too large; fast-forwarding live websocket checkpoint', {
        oldLastProcessed,
        newLastProcessed: lastProcessedL2Block,
        latestBlock,
        skippedBlocks: lastProcessedL2Block - oldLastProcessed,
        recoveryApi: '/api/v1/events/replay',
      });
    }

    const fromBlock = lastProcessedL2Block + 1;
    const toBlock = Math.min(latestBlock, fromBlock + Math.max(1, L2_MAX_BLOCK_RANGE) - 1);

    logger.info('[EVENT-GATEWAY] L2 event poll advanced', {
      fromBlock,
      toBlock,
      latestBlock,
      remainingBlocks: latestBlock - toBlock,
    });

    const transferLogs = await l2RpcProvider.getLogs({
      fromBlock,
      toBlock,
      topics: [TRANSFER_TOPIC],
    });

    const bridgeTxHashes = new Set<string>();

    if (L2_BRIDGE_ADDRESS) {
      const bridgeLogs = await l2RpcProvider.getLogs({
        address: L2_BRIDGE_ADDRESS,
        fromBlock,
        toBlock,
      });

      for (const log of bridgeLogs) {
        bridgeTxHashes.add(log.transactionHash);
      }

      for (const log of bridgeLogs) {
        await handleBridgeLog('L2', log);
      }
    }

    for (const log of transferLogs) {
      await handleTransferLog('L2', log, bridgeTxHashes.has(log.transactionHash));
    }

    const nativeToBlock = Math.min(toBlock, fromBlock + Math.max(0, L2_NATIVE_MAX_BLOCKS_PER_POLL) - 1);
    for (let blockNumber = fromBlock; blockNumber <= nativeToBlock; blockNumber += 1) {
      await handleL2Block(blockNumber);
    }

    lastProcessedL2Block = toBlock;
  } catch (error: any) {
    logger.error('[EVENT-GATEWAY] Native transfer poll failed', {
      error: error.message,
    });
  } finally {
    isPollingL2 = false;
  }
}

async function pollL1BridgeEvents(): Promise<void> {
  if (!l1RpcProvider || !L1_BRIDGE_ADDRESS) {
    return;
  }

  if (isPollingL1) {
    logger.warn('[EVENT-GATEWAY] Skipping overlapping L1 bridge poll');
    return;
  }

  isPollingL1 = true;

  try {
    const latestBlock = await l1RpcProvider.getBlockNumber();

    if (lastProcessedL1BridgeBlock === null) {
      lastProcessedL1BridgeBlock = latestBlock;
      return;
    }

    if (latestBlock <= lastProcessedL1BridgeBlock) {
      return;
    }

    logger.info('[EVENT-GATEWAY] L1 bridge poll advanced', {
      fromBlock: lastProcessedL1BridgeBlock + 1,
      toBlock: latestBlock,
    });

    const bridgeLogs = await l1RpcProvider.getLogs({
      address: L1_BRIDGE_ADDRESS,
      fromBlock: lastProcessedL1BridgeBlock + 1,
      toBlock: latestBlock,
    });

    for (const log of bridgeLogs) {
      await handleBridgeLog('L1', log);
    }

    lastProcessedL1BridgeBlock = latestBlock;
  } catch (error: any) {
    logger.error('[EVENT-GATEWAY] L1 bridge poll failed', {
      error: error.message,
    });
  } finally {
    isPollingL1 = false;
  }
}

async function start(): Promise<void> {
  logger.info('[EVENT-GATEWAY] Starting event gateway', {
    port: EVENT_GATEWAY_PORT,
    l1RpcUrl: L1_RPC_URL || 'not_configured',
    l2RpcUrl: L2_RPC_URL,
    l1BridgeAddress: L1_BRIDGE_ADDRESS || 'not_configured',
    bridgeAddress: L2_BRIDGE_ADDRESS || 'not_configured',
  });

  wss.on('connection', (ws: any) => {
    sendGatewayStatus(ws, 'connected').catch((error) => {
      logger.warn('[EVENT-GATEWAY] Failed to send connection status', { error: error.message });
    });

    ws.on('message', (data: any) => {
      const raw = typeof data === 'string' ? data : data.toString();
      if (raw === 'ping') {
        ws.send('pong');
      }
    });
  });

  lastProcessedL2Block = await l2RpcProvider.getBlockNumber();
  if (l1RpcProvider && L1_BRIDGE_ADDRESS) {
    lastProcessedL1BridgeBlock = await l1RpcProvider.getBlockNumber();
  }
  nativeTransferPollTimer = setInterval(() => {
    pollL2Events().catch((error) => {
      logger.error('[EVENT-GATEWAY] L2 event poll loop failed', {
        error: error.message,
      });
    });
    pollL1BridgeEvents().catch((error) => {
      logger.error('[EVENT-GATEWAY] L1 bridge poll loop failed', {
        error: error.message,
      });
    });
  }, 2000);
  checkpointTimer = setInterval(broadcastCheckpoint, Math.max(5000, EVENT_GATEWAY_CHECKPOINT_INTERVAL_MS));

  logger.info('[EVENT-GATEWAY] Event gateway started', {
    listen: `ws://0.0.0.0:${EVENT_GATEWAY_PORT}`,
  });
}

async function shutdown(signal: string): Promise<void> {
  logger.info('[EVENT-GATEWAY] Shutting down', { signal });

  try {
    if (nativeTransferPollTimer) {
      clearInterval(nativeTransferPollTimer);
      nativeTransferPollTimer = null;
    }
    if (checkpointTimer) {
      clearInterval(checkpointTimer);
      checkpointTimer = null;
    }
    wss.close();
    try {
      await l2RpcProvider.destroy();
    } catch {}
    if (l1RpcProvider) {
      await l1RpcProvider.destroy();
    }
  } catch (error: any) {
    logger.error('[EVENT-GATEWAY] Error during shutdown', { error: error.message });
  }

  process.exit(0);
}

start().catch((error: any) => {
  logger.error('[EVENT-GATEWAY] Fatal startup error', { error: error.message });
  process.exit(1);
});

process.on('SIGINT', () => {
  shutdown('SIGINT').catch(() => process.exit(1));
});

process.on('SIGTERM', () => {
  shutdown('SIGTERM').catch(() => process.exit(1));
});
