import { Router, Request, Response } from 'express';
import { getTransactionsByAddress, getAddressTransactionCount, TransactionSortOrder } from '../../database/queries/transactions';
import { getLogsByTransactionHashes } from '../../database/queries/logs';
import {
  getBridgeHistoryByAddress,
  getBridgeHistoryCountByAddress,
  getBridgeLinksByTransactionHashes,
} from '../../database/queries/bridge';
import {
  APIResponse,
  AddressTransaction,
  BridgeRecord,
  BridgeRecordWithChallenge,
  BridgeTransactionLink,
  Transaction,
  TransactionCategory,
} from '../../types';
import cacheService from '../../services/cache.service';
import rpcService from '../../services/rpc.service';
import logger from '../../utils/logger';
import { buildLogsByTxHash, enrichBridgeLink, enrichBridgeRecord } from '../utils/bridge';
import { heavyReadLimiter } from '../middleware/rate-limit';

const router = Router();

function parseLimit(value: string | undefined, fallback: number, max: number): number {
  const parsed = Number.parseInt(value || `${fallback}`, 10);
  if (Number.isNaN(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, max);
}

const ERC20_TRANSFER_TOPIC0 = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const FAUCET_CLAIMED_TOPIC0 = '0x1d0ceb886b2662727559d4511e1fd2af552727584e3dcc5d6892fed95c56b599';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

function padAddressTopic(address: string): string {
  return `0x000000000000000000000000${address.toLowerCase().slice(2)}`;
}

function withFeeAndClassification(tx: Transaction, isContractCall: boolean): AddressTransaction {
  const gasPriceBid = tx.maxFeePerGas || tx.gasPrice;
  const gasPricePaid = tx.effectiveGasPrice || tx.gasPrice;

  return {
    ...tx,
    fee: (gasPricePaid * tx.gasUsed).toString(),
    gasPriceBid: gasPriceBid.toString(),
    gasPricePaid: gasPricePaid.toString(),
    gasFeeBase: tx.baseFeePerGas !== null ? tx.baseFeePerGas.toString() : null,
    gasFeeMax: tx.maxFeePerGas !== null ? tx.maxFeePerGas.toString() : null,
    gasFeeMaxPriority: tx.maxPriorityFeePerGas !== null ? tx.maxPriorityFeePerGas.toString() : null,
    isContractCall,
    classification: tx.toAddress ? (isContractCall ? 'contract_call' : 'eoa_transfer') : 'contract_creation',
    hasErc20Transfer: false,
    hasInternalTransfers: false,
    txCategory: classifyCategory(tx, false),
    isBridgeTransaction: false,
    bridgeContext: null,
  } as AddressTransaction;
}

function classifyCategory(tx: Transaction, hasErc20Transfer: boolean): TransactionCategory {
  if (hasErc20Transfer) return 'token_transfer';
  if (tx.toAddress && tx.value !== '0') return 'normal';
  if (!tx.toAddress) return 'contract_call';
  if (tx.value === '0') return 'contract_call';
  return 'other';
}

function decodeTransferAmount(data: string | null | undefined): string | null {
  if (!data || data === '0x') return null;
  try {
    return BigInt(data).toString();
  } catch {
    return null;
  }
}

function decodeFirstUint256Word(data: string | null | undefined): string | null {
  const normalized = data?.startsWith('0x') ? data.slice(2) : data || '';
  if (normalized.length < 64) return null;
  try {
    return BigInt(`0x${normalized.slice(0, 64)}`).toString();
  } catch {
    return null;
  }
}

function attachAssetSummary(tx: AddressTransaction): AddressTransaction {
  if (tx.bridgeContext?.amount) {
    const isNativeBridge = (tx.bridgeContext.tokenAddress || ZERO_ADDRESS).toLowerCase() === ZERO_ADDRESS;
    return {
      ...tx,
      amount: tx.bridgeContext.amount,
      amountSource: 'bridge',
      assetAddress: tx.bridgeContext.tokenAddress,
      assetSymbol: isNativeBridge ? 'ETH' : tx.tokenSymbol ?? null,
      assetName: isNativeBridge ? 'Ether' : tx.tokenName ?? null,
      assetDecimals: isNativeBridge ? 18 : tx.tokenDecimals ?? null,
    } as AddressTransaction;
  }

  if (tx.tokenTransferAmount) {
    const tokenAddress = tx.tokenAddress?.toLowerCase() ?? null;
    const isNativeAsset = tokenAddress === ZERO_ADDRESS;
    return {
      ...tx,
      amount: tx.tokenTransferAmount,
      amountSource: tx.hasInternalTransfers ? 'faucet' : 'erc20_transfer',
      assetAddress: tx.tokenAddress ?? null,
      assetSymbol: isNativeAsset ? 'ETH' : tx.tokenSymbol ?? null,
      assetName: isNativeAsset ? 'Ether' : tx.tokenName ?? null,
      assetDecimals: isNativeAsset ? 18 : tx.tokenDecimals ?? null,
    } as AddressTransaction;
  }

  return {
    ...tx,
    amount: tx.value,
    amountSource: 'native_value',
    assetAddress: ZERO_ADDRESS,
    assetSymbol: 'ETH',
    assetName: 'Ether',
    assetDecimals: 18,
  } as AddressTransaction;
}

function attachBridgeContext(
  tx: AddressTransaction,
  bridgeLink: BridgeTransactionLink | undefined
): AddressTransaction {
  if (!bridgeLink) {
    return {
      ...tx,
      isBridgeTransaction: false,
      bridgeContext: null,
    };
  }

  return {
    ...tx,
    isBridgeTransaction: true,
    bridgeContext: enrichBridgeLink(bridgeLink, tx.tokenAddress),
  };
}

function parseOffset(value: string | undefined): number {
  const parsed = Number.parseInt(value || '0', 10);
  if (Number.isNaN(parsed) || parsed < 0) return 0;
  return parsed;
}

function parseSortOrder(...values: Array<string | undefined>): TransactionSortOrder {
  const value = values.find(Boolean)?.toLowerCase();
  if (value === 'asc' || value === 'oldest' || value === 'oldest_first') return 'asc';
  return 'desc';
}

function withExplorerCompatibility(tx: AddressTransaction): AddressTransaction & { timeStamp: string } {
  return {
    ...tx,
    // Some explorer UI code expects Etherscan-style `timeStamp`.
    // Keep the canonical `timestamp` too so existing API consumers are not broken.
    timeStamp: tx.timestamp.toString(),
  };
}

/**
 * GET /api/v1/address/:address/transactions
 * Get transactions for an address
 */
router.get('/:address/transactions', heavyReadLimiter, async (req: Request, res: Response) => {
  try {
    const { address } = req.params;
    const limit = parseLimit(req.query.limit as string | undefined, 50, 200);
    const offset = parseOffset(req.query.offset as string | undefined);
    const sortOrder = parseSortOrder(
      req.query.sort as string | undefined,
      req.query.order as string | undefined,
      req.query.direction as string | undefined
    );

    // Validate address
    if (!/^0x[a-fA-F0-9]{40}$/.test(address)) {
      const response: APIResponse<null> = {
        success: false,
        error: 'Invalid address format',
      };
      return res.status(400).json(response);
    }

    // Check cache
    const cacheKey = `address:${address}:txs:${limit}:${offset}:${sortOrder}`;
    const cached = await cacheService.get<AddressTransaction[]>(cacheKey);

    if (cached) {
      const compatible = cached.map((tx) => withExplorerCompatibility(tx));
      const response: APIResponse<AddressTransaction[]> = {
        success: true,
        data: compatible,
        meta: {
          limit,
          offset,
          sort: sortOrder,
          order: sortOrder,
          orderBy: 'blockNumber,transactionIndex',
        },
      };
      return res.json(response);
    }

    // Fetch from database
    const transactions = await getTransactionsByAddress(address.toLowerCase(), limit, offset, sortOrder);
    const total = await getAddressTransactionCount(address.toLowerCase());

    const uniqueTargets = Array.from(
      new Set(transactions.map((tx) => tx.toAddress?.toLowerCase()).filter(Boolean))
    ) as string[];

    const contractMap = new Map<string, boolean>();
    await Promise.all(
      uniqueTargets.map(async (target) => {
        const isContract = await rpcService.isContractAddress(target);
        contractMap.set(target, isContract);
      })
    );

    let enriched: AddressTransaction[] = transactions.map((tx) => {
      const isContractCall = tx.toAddress
        ? contractMap.get(tx.toAddress.toLowerCase()) || false
        : false;
      return withFeeAndClassification(tx, isContractCall);
    });

    if (transactions.length > 0) {
      const hashes = transactions.map((tx) => tx.hash);
      const logs = await getLogsByTransactionHashes(hashes);
      const targetTopic = padAddressTopic(address);

      const logByTx = new Map<string, { token: string }>();
      const faucetClaimByTx = new Map<string, { token: string; amount: string | null }>();
      const targetAddress = address.toLowerCase();
      for (const log of logs) {
        if (log.topic0 === ERC20_TRANSFER_TOPIC0) {
          if (log.topic1 !== targetTopic && log.topic2 !== targetTopic) continue;
          if (!logByTx.has(log.transactionHash)) {
            logByTx.set(log.transactionHash, { token: log.address });
          }
          continue;
        }

        if (
          log.topic0 === FAUCET_CLAIMED_TOPIC0
          && (log.topic2 === targetTopic || log.address.toLowerCase() === targetAddress)
        ) {
          const token = log.topic3 && log.topic3.length === 66 ? `0x${log.topic3.slice(-40)}` : ZERO_ADDRESS;
          const amount = decodeFirstUint256Word(log.data);
          const existing = faucetClaimByTx.get(log.transactionHash);
          // Prefer the native ETH drip when a faucet claim contains multiple assets.
          if (!existing || token.toLowerCase() === ZERO_ADDRESS) {
            faucetClaimByTx.set(log.transactionHash, { token: token.toLowerCase(), amount });
          }
        }
      }

      const tokenAddresses = Array.from(new Set([
        ...Array.from(logByTx.values()).map((v) => v.token.toLowerCase()),
        ...Array.from(faucetClaimByTx.values())
          .map((v) => v.token.toLowerCase())
          .filter((token) => token !== ZERO_ADDRESS),
      ]));
      const tokenMeta = new Map<string, { name: string | null; symbol: string | null; decimals: number | null }>();
      await Promise.all(tokenAddresses.map(async (token) => {
        const meta = await rpcService.getTokenMetadata(token);
        tokenMeta.set(token, meta);
      }));

      enriched = enriched.map((tx) => {
        const entry = logByTx.get(tx.hash);
        const faucetEntry = faucetClaimByTx.get(tx.hash);
        if (!entry && !faucetEntry) {
          return {
            ...tx,
            hasErc20Transfer: false,
            hasInternalTransfers: false,
            tokenTransferAmount: null,
            txCategory: classifyCategory(tx, false),
          } as AddressTransaction;
        }

        if (!entry && faucetEntry) {
          const isNativeFaucet = faucetEntry.token.toLowerCase() === ZERO_ADDRESS;
          const meta = isNativeFaucet
            ? { name: 'Ether', symbol: 'ETH', decimals: 18 }
            : tokenMeta.get(faucetEntry.token.toLowerCase()) || { name: null, symbol: null, decimals: null };

          return {
            ...tx,
            tokenAddress: faucetEntry.token.toLowerCase(),
            tokenName: meta.name,
            tokenSymbol: meta.symbol,
            tokenDecimals: meta.decimals,
            tokenTransferAmount: faucetEntry.amount,
            hasErc20Transfer: !isNativeFaucet,
            hasInternalTransfers: isNativeFaucet,
            txCategory: isNativeFaucet ? 'internal' : 'token_transfer',
          } as AddressTransaction;
        }

        const erc20Entry = entry!;
        const meta = tokenMeta.get(erc20Entry.token.toLowerCase()) || { name: null, symbol: null, decimals: null };
        const transferLog = logs.find((log) => log.transactionHash === tx.hash && log.address === erc20Entry.token);
        return {
          ...tx,
          tokenAddress: erc20Entry.token.toLowerCase(),
          tokenName: meta.name,
          tokenSymbol: meta.symbol,
          tokenDecimals: meta.decimals,
          tokenTransferAmount: decodeTransferAmount(transferLog?.data),
          hasErc20Transfer: true,
          hasInternalTransfers: false,
          txCategory: classifyCategory(tx, true),
        } as AddressTransaction;
      });
    }

    const bridgeLinks = await getBridgeLinksByTransactionHashes(transactions.map((tx) => tx.hash));
    const bridgeAware = enriched
      .map((tx) => attachBridgeContext(tx, bridgeLinks.get(tx.hash.toLowerCase())))
      .map(attachAssetSummary)
      .map(withExplorerCompatibility);

    // Cache result
    await cacheService.set(cacheKey, bridgeAware, 30);

    const response: APIResponse<AddressTransaction[]> = {
      success: true,
      data: bridgeAware,
      meta: {
        limit,
        offset,
        sort: sortOrder,
        order: sortOrder,
        orderBy: 'blockNumber,transactionIndex',
        total,
      },
    };

    res.json(response);
  } catch (error: any) {
    logger.error('Error fetching address transactions', { error: error.message });

    const response: APIResponse<null> = {
      success: false,
      error: 'Failed to fetch transactions',
    };

    res.status(500).json(response);
  }
});

/**
 * GET /api/v1/address/:address/bridge-history
 * Get bridge history for an address across both directions
 */
router.get('/:address/bridge-history', heavyReadLimiter, async (req: Request, res: Response) => {
  try {
    const { address } = req.params;
    const limit = parseLimit(req.query.limit as string | undefined, 50, 200);
    const offset = parseOffset(req.query.offset as string | undefined);

    if (!/^0x[a-fA-F0-9]{40}$/.test(address)) {
      return res.status(400).json({ success: false, error: 'Invalid address format' });
    }

    const lower = address.toLowerCase();
    const cacheKey = `address:${lower}:bridge:${limit}:${offset}`;
    const cached = await cacheService.get<BridgeRecordWithChallenge[]>(cacheKey);

    if (cached) {
      return res.json({
        success: true,
        data: cached,
        meta: { limit, offset, total: cached.length },
      });
    }

    const [history, total] = await Promise.all([
      getBridgeHistoryByAddress(lower, limit, offset),
      getBridgeHistoryCountByAddress(lower),
    ]);

    const l2Hashes = history
      .map((record) => record.l2TxHash?.toLowerCase())
      .filter((hash): hash is string => Boolean(hash));
    const logsByTxHash = buildLogsByTxHash(await getLogsByTransactionHashes(l2Hashes));
    const enrichedHistory = history.map((record) => enrichBridgeRecord(record, logsByTxHash));
    await cacheService.set(cacheKey, enrichedHistory, 10);

    const response: APIResponse<BridgeRecordWithChallenge[]> = {
      success: true,
      data: enrichedHistory,
      meta: { limit, offset, total },
    };

    res.json(response);
  } catch (error: any) {
    logger.error('Error fetching address bridge history', { error: error.message });
    res.status(500).json({ success: false, error: 'Failed to fetch bridge history' });
  }
});

/**
 * GET /api/v1/address/:address/count
 * Get transaction count for an address
 */
router.get('/:address/count', async (req: Request, res: Response) => {
  try {
    const { address } = req.params;

    if (!/^0x[a-fA-F0-9]{40}$/.test(address)) {
      const response: APIResponse<null> = {
        success: false,
        error: 'Invalid address format',
      };
      return res.status(400).json(response);
    }

    const count = await getAddressTransactionCount(address.toLowerCase());

    const response: APIResponse<{ count: number }> = {
      success: true,
      data: { count },
    };

    res.json(response);
  } catch (error: any) {
    logger.error('Error fetching address count', { error: error.message });

    const response: APIResponse<null> = {
      success: false,
      error: 'Failed to fetch transaction count',
    };

    res.status(500).json(response);
  }
});

export default router;
