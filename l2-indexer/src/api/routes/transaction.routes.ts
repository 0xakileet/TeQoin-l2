import { Router, Request, Response } from 'express';
import { ethers } from 'ethers';
import { getLatestTransactions, getTransaction } from '../../database/queries/transactions';
import { getLogsByTransaction, getLogsByTransactionHashes } from '../../database/queries/logs';
import { getBridgeLinksByTransactionHashes } from '../../database/queries/bridge';
import {
  APIResponse,
  BridgeTransactionLink,
  EnrichedTransaction,
  Log,
  Transaction,
  TransactionClassification,
  TransactionCategory,
} from '../../types';
import cacheService from '../../services/cache.service';
import rpcService from '../../services/rpc.service';
import logger from '../../utils/logger';
import { enrichBridgeLink } from '../utils/bridge';
import config from '../../config';
import { heavyReadLimiter } from '../middleware/rate-limit';

const router = Router();

const ERC20_TRANSFER_TOPIC0 = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const FAUCET_CLAIMED_TOPIC0 = '0x1d0ceb886b2662727559d4511e1fd2af552727584e3dcc5d6892fed95c56b599';
const L2_BRIDGE_IFACE = new ethers.Interface([
  'function processDeposit(address token,address recipient,uint256 amount,bytes32 depositId)',
]);
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

function padAddressTopic(address: string): string {
  return `0x000000000000000000000000${address.toLowerCase().slice(2)}`;
}

function parseLimit(value: string | undefined, fallback: number, max: number): number {
  const parsed = Number.parseInt(value || `${fallback}`, 10);
  if (Number.isNaN(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, max);
}

function classifyTransaction(tx: Transaction, isContractCall: boolean): TransactionClassification {
  if (!tx.toAddress) return 'contract_creation';
  return isContractCall ? 'contract_call' : 'eoa_transfer';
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

function topicToAddress(topic: string | null | undefined): string | null {
  if (!topic || !topic.startsWith('0x') || topic.length !== 66) return null;
  return `0x${topic.slice(-40)}`.toLowerCase();
}

function attachAssetSummary(tx: EnrichedTransaction): EnrichedTransaction {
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
    };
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
    };
  }

  return {
    ...tx,
    amount: tx.value,
    amountSource: 'native_value',
    assetAddress: ZERO_ADDRESS,
    assetSymbol: 'ETH',
    assetName: 'Ether',
    assetDecimals: 18,
  };
}

function attachBridgeContext(
  tx: EnrichedTransaction,
  bridgeLink: BridgeTransactionLink | undefined
): EnrichedTransaction {
  const link = bridgeLink || inferL2BridgeCallContext(tx);

  if (!link) {
    return {
      ...tx,
      isBridgeTransaction: false,
      bridgeContext: null,
    };
  }

  return {
    ...tx,
    isBridgeTransaction: true,
    bridgeContext: enrichBridgeLink(link, tx.tokenAddress),
  };
}

function inferL2BridgeCallContext(tx: Transaction): BridgeTransactionLink | null {
  const toAddress = tx.toAddress?.toLowerCase();
  if (!toAddress || !config.bridge.l2Addresses.includes(toAddress)) {
    return null;
  }

  if (!tx.input?.toLowerCase().startsWith('0xacf32884')) {
    return null;
  }

  try {
    const decoded = L2_BRIDGE_IFACE.decodeFunctionData('processDeposit', tx.input);
    const token = String(decoded.token).toLowerCase();
    const recipient = String(decoded.recipient).toLowerCase();
    const amount = decoded.amount.toString();
    const depositId = String(decoded.depositId).toLowerCase();

    return {
      bridgeId: depositId,
      direction: 'l1_to_l2',
      role: 'settlement',
      phase: 'l2_settlement',
      activityType: 'bridge_deposit',
      status: tx.status ? 'processed' : 'failed',
      tokenAddress: token,
      amount,
      fromAddress: recipient,
      toAddress: recipient,
      l1Timestamp: null,
      l1QueueTimestamp: null,
      l1FinalizationTimestamp: null,
      l2Timestamp: tx.timestamp,
    };
  } catch (error) {
    return null;
  }
}

async function attachTokenMetadata(
  tx: EnrichedTransaction,
  logs: Log[]
): Promise<EnrichedTransaction> {
  const targetTopicFrom = padAddressTopic(tx.fromAddress);
  const targetTopicTo = tx.toAddress ? padAddressTopic(tx.toAddress) : null;
  const zeroTopic = padAddressTopic('0x0000000000000000000000000000000000000000');

  const transferLog = logs.find((log) => {
    if (log.topic0 !== ERC20_TRANSFER_TOPIC0) return false;
    if (log.transactionHash.toLowerCase() != tx.hash.toLowerCase()) return false;
    if (log.topic1 === targetTopicFrom || log.topic2 === targetTopicFrom) return true;
    if (targetTopicTo && (log.topic1 === targetTopicTo || log.topic2 === targetTopicTo)) return true;
    if (log.topic1 === zeroTopic || log.topic2 === zeroTopic) return true;
    return false;
  });

  if (!transferLog) {
    const faucetClaimLog = logs.find((log) => {
      if (log.topic0 !== FAUCET_CLAIMED_TOPIC0) return false;
      if (log.transactionHash.toLowerCase() !== tx.hash.toLowerCase()) return false;
      return true;
    });

    if (faucetClaimLog) {
      const token = topicToAddress(faucetClaimLog.topic3) || ZERO_ADDRESS;
      const isNativeFaucet = token === ZERO_ADDRESS;
      const meta = isNativeFaucet
        ? { name: 'Ether', symbol: 'ETH', decimals: 18 }
        : await rpcService.getTokenMetadata(token);

      return {
        ...tx,
        tokenAddress: token,
        tokenName: meta.name,
        tokenSymbol: meta.symbol,
        tokenDecimals: meta.decimals,
        tokenTransferAmount: decodeFirstUint256Word(faucetClaimLog.data),
        hasErc20Transfer: !isNativeFaucet,
        hasInternalTransfers: isNativeFaucet,
        txCategory: isNativeFaucet ? 'internal' : 'token_transfer',
      };
    }
  }

  if (!transferLog) {
    return {
      ...tx,
      hasErc20Transfer: false,
      hasInternalTransfers: false,
      tokenTransferAmount: null,
      txCategory: classifyCategory(tx, false),
    };
  }

  const meta = await rpcService.getTokenMetadata(transferLog.address);
  return {
    ...tx,
    tokenAddress: transferLog.address.toLowerCase(),
    tokenName: meta.name,
    tokenSymbol: meta.symbol,
    tokenDecimals: meta.decimals,
    tokenTransferAmount: decodeTransferAmount(transferLog.data),
    hasErc20Transfer: true,
    hasInternalTransfers: false,
    txCategory: classifyCategory(tx, true),
  };
}

async function attachTokenMetadataBatch(
  txs: EnrichedTransaction[]
): Promise<EnrichedTransaction[]> {
  if (txs.length === 0) return txs;

  const hashes = txs.map((t) => t.hash);
  const logs = await getLogsByTransactionHashes(hashes);

  const logsByTx = new Map<string, Log[]>();
  for (const log of logs) {
    const key = log.transactionHash.toLowerCase();
    const arr = logsByTx.get(key) || [];
    arr.push(log);
    logsByTx.set(key, arr);
  }

  const tokenAddresses = new Set<string>();
  for (const log of logs) {
    if (log.topic0 == ERC20_TRANSFER_TOPIC0) tokenAddresses.add(log.address.toLowerCase());
    if (log.topic0 == FAUCET_CLAIMED_TOPIC0) {
      const token = topicToAddress(log.topic3);
      if (token && token !== ZERO_ADDRESS) tokenAddresses.add(token);
    }
  }
  const tokenMeta = new Map<string, { name: string | null; symbol: string | null; decimals: number | null }>();
  await Promise.all(Array.from(tokenAddresses).map(async (addr) => {
    const meta = await rpcService.getTokenMetadata(addr);
    tokenMeta.set(addr, meta);
  }));

  return txs.map((tx) => {
    const logsForTx = logsByTx.get(tx.hash.toLowerCase()) || [];
    const targetFrom = padAddressTopic(tx.fromAddress);
    const targetTo = tx.toAddress ? padAddressTopic(tx.toAddress) : null;
    const zeroTopic = padAddressTopic('0x0000000000000000000000000000000000000000');

    const transferLog = logsForTx.find((log) => {
      if (log.topic0 !== ERC20_TRANSFER_TOPIC0) return false;
      if (log.topic1 === targetFrom || log.topic2 === targetFrom) return true;
      if (targetTo && (log.topic1 === targetTo || log.topic2 === targetTo)) return true;
      if (log.topic1 === zeroTopic || log.topic2 === zeroTopic) return true;
      return false;
    });

    if (!transferLog) {
      const faucetClaimLog = logsForTx.find((log) => log.topic0 === FAUCET_CLAIMED_TOPIC0);

      if (faucetClaimLog) {
        const token = topicToAddress(faucetClaimLog.topic3) || ZERO_ADDRESS;
        const isNativeFaucet = token === ZERO_ADDRESS;
        const meta = isNativeFaucet
          ? { name: 'Ether', symbol: 'ETH', decimals: 18 }
          : tokenMeta.get(token) || { name: null, symbol: null, decimals: null };

        return {
          ...tx,
          tokenAddress: token,
          tokenName: meta.name,
          tokenSymbol: meta.symbol,
          tokenDecimals: meta.decimals,
          tokenTransferAmount: decodeFirstUint256Word(faucetClaimLog.data),
          hasErc20Transfer: !isNativeFaucet,
          hasInternalTransfers: isNativeFaucet,
          txCategory: isNativeFaucet ? 'internal' : 'token_transfer',
        };
      }

      return {
        ...tx,
        hasErc20Transfer: false,
        hasInternalTransfers: false,
        tokenTransferAmount: null,
        txCategory: classifyCategory(tx, false),
      };
    }
    const meta = tokenMeta.get(transferLog.address.toLowerCase()) || { name: null, symbol: null, decimals: null };
    return {
      ...tx,
      tokenAddress: transferLog.address.toLowerCase(),
      tokenName: meta.name,
      tokenSymbol: meta.symbol,
      tokenDecimals: meta.decimals,
      tokenTransferAmount: decodeTransferAmount(transferLog.data),
      hasErc20Transfer: true,
      hasInternalTransfers: false,
      txCategory: classifyCategory(tx, true),
    };
  });
}

function withFeeAndClassification(tx: Transaction, isContractCall: boolean): EnrichedTransaction {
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
    classification: classifyTransaction(tx, isContractCall),
    hasErc20Transfer: false,
    hasInternalTransfers: false,
    txCategory: classifyCategory(tx, false),
    isBridgeTransaction: false,
    bridgeContext: null,
  };
}

async function enrichTransaction(tx: Transaction): Promise<EnrichedTransaction> {
  if (!tx.toAddress) {
    return withFeeAndClassification(tx, false);
  }

  const isContractCall = await rpcService.isContractAddress(tx.toAddress);
  return withFeeAndClassification(tx, isContractCall);
}

async function enrichTransactions(transactions: Transaction[]): Promise<EnrichedTransaction[]> {
  const uniqueTargets = Array.from(
    new Set(transactions.map((tx) => tx.toAddress?.toLowerCase()).filter(Boolean))
  ) as string[];

  const contractMap = new Map<string, boolean>();
  await Promise.all(
    uniqueTargets.map(async (address) => {
      const isContract = await rpcService.isContractAddress(address);
      contractMap.set(address, isContract);
    })
  );

  return transactions.map((tx) => {
    if (!tx.toAddress) return withFeeAndClassification(tx, false);
    const isContractCall = contractMap.get(tx.toAddress.toLowerCase()) || false;
    return withFeeAndClassification(tx, isContractCall);
  });
}

async function attachBridgeContextBatch(
  txs: EnrichedTransaction[]
): Promise<EnrichedTransaction[]> {
  if (txs.length === 0) return txs;

  const bridgeLinks = await getBridgeLinksByTransactionHashes(txs.map((tx) => tx.hash));
  return txs.map((tx) => attachBridgeContext(tx, bridgeLinks.get(tx.hash.toLowerCase())));
}

/**
 * GET /api/v1/transaction/latest?limit=20
 * Latest transaction feed (global)
 */
router.get('/latest', heavyReadLimiter, async (req: Request, res: Response) => {
  try {
    const limit = parseLimit(req.query.limit as string | undefined, 20, 100);

    // Check cache
    const cacheKey = `tx:latest:v2:${limit}`;
    const cached = await cacheService.get<EnrichedTransaction[]>(cacheKey);

    if (cached) {
      const response: APIResponse<EnrichedTransaction[]> = {
        success: true,
        data: cached,
        meta: { limit, total: cached.length },
      };
      return res.json(response);
    }

    const transactions = await getLatestTransactions(limit);
    const enriched = await enrichTransactions(transactions);
    const withToken = await attachTokenMetadataBatch(enriched);
    const withBridge = (await attachBridgeContextBatch(withToken)).map(attachAssetSummary);

    await cacheService.set(cacheKey, withBridge, 2);

    const response: APIResponse<EnrichedTransaction[]> = {
      success: true,
      data: withBridge,
      meta: { limit, total: withBridge.length },
    };

    res.json(response);
  } catch (error: any) {
    logger.error('Error fetching latest transactions', { error: error.message });

    const response: APIResponse<null> = {
      success: false,
      error: 'Failed to fetch latest transactions',
    };

    res.status(500).json(response);
  }
});

/**
 * GET /api/v1/transaction/:hash
 * Get transaction by hash
 */
router.get('/:hash', async (req: Request, res: Response) => {
  try {
    const { hash } = req.params;

    // Validate hash
    if (!/^0x[a-fA-F0-9]{64}$/.test(hash)) {
      const response: APIResponse<null> = {
        success: false,
        error: 'Invalid transaction hash format',
      };
      return res.status(400).json(response);
    }

    // Check cache
    const cacheKey = `tx:v2:${hash}`;
    const cached = await cacheService.get<EnrichedTransaction>(cacheKey);

    if (cached) {
      const response: APIResponse<EnrichedTransaction> = {
        success: true,
        data: cached,
      };
      return res.json(response);
    }

    // Fetch from database
    const transaction = await getTransaction(hash);

    if (!transaction) {
      const response: APIResponse<null> = {
        success: false,
        error: 'Transaction not found',
      };
      return res.status(404).json(response);
    }

    const enriched = await enrichTransaction(transaction);
    const logs = await getLogsByTransaction(hash);
    const withToken = await attachTokenMetadata(enriched, logs);
    const bridgeLinks = await getBridgeLinksByTransactionHashes([hash.toLowerCase()]);
    const withBridge = attachAssetSummary(attachBridgeContext(withToken, bridgeLinks.get(hash.toLowerCase())));

    // Cache result
    await cacheService.set(cacheKey, withBridge, 300);

    const response: APIResponse<EnrichedTransaction> = {
      success: true,
      data: withBridge,
    };

    res.json(response);
  } catch (error: any) {
    logger.error('Error fetching transaction', { error: error.message });

    const response: APIResponse<null> = {
      success: false,
      error: 'Failed to fetch transaction',
    };

    res.status(500).json(response);
  }
});

/**
 * GET /api/v1/transaction/:hash/logs
 * Get logs for a transaction
 */
router.get('/:hash/logs', async (req: Request, res: Response) => {
  try {
    const { hash } = req.params;

    if (!/^0x[a-fA-F0-9]{64}$/.test(hash)) {
      const response: APIResponse<null> = {
        success: false,
        error: 'Invalid transaction hash format',
      };
      return res.status(400).json(response);
    }

    // Check cache
    const cacheKey = `tx:${hash}:logs`;
    const cached = await cacheService.get<Log[]>(cacheKey);

    if (cached) {
      const response: APIResponse<Log[]> = {
        success: true,
        data: cached,
      };
      return res.json(response);
    }

    // Fetch from database
    const logs = await getLogsByTransaction(hash);

    // Cache result
    await cacheService.set(cacheKey, logs, 300);

    const response: APIResponse<Log[]> = {
      success: true,
      data: logs,
    };

    res.json(response);
  } catch (error: any) {
    logger.error('Error fetching transaction logs', { error: error.message });

    const response: APIResponse<null> = {
      success: false,
      error: 'Failed to fetch logs',
    };

    res.status(500).json(response);
  }
});

export default router;
