import { Router, Request, Response } from 'express';
import { getEstimatedTransactionStatsCounts } from '../../database/queries/transactions';
import { getState, getIndexerStatus } from '../../database/queries/state';
import { query } from '../../database/connection';
import { APIResponse, StatsResponse } from '../../types';
import cacheService from '../../services/cache.service';
import logger from '../../utils/logger';

const router = Router();

/**
 * GET /api/v1/stats
 * Get indexer statistics
 */
router.get('/', async (req: Request, res: Response) => {
  try {
    const cacheKey = 'stats:overview';
    const cached = await cacheService.get<StatsResponse>(cacheKey);
    if (cached) {
      return res.json({ success: true, data: cached });
    }

    const [
      transactionCounts,
      estimatedCounts,
      lastIndexedBlock,
      indexerStatus,
      startedAt,
    ] = await Promise.all([
      getEstimatedTransactionStatsCounts(),
      getEstimatedTableCounts(),
      getState('last_indexed_block'),
      getIndexerStatus(),
      getState('indexer_started_at'),
    ]);

    let uptime = 'unknown';
    if (startedAt && startedAt !== '') {
      const startTime = new Date(startedAt).getTime();
      const now = Date.now();
      const uptimeMs = now - startTime;
      uptime = formatUptime(uptimeMs);
    }

    const stats: StatsResponse = {
      totalBlocks: parseInt(lastIndexedBlock || '0'),
      totalTransactions: transactionCounts.totalTransactions,
      totalSendTransactions: transactionCounts.totalSendTransactions,
      totalErc20Transactions: transactionCounts.totalErc20Transactions,
      totalBridgeTransactions: estimatedCounts.bridgeTransactions,
      lastIndexedBlock: parseInt(lastIndexedBlock || '0'),
      indexerStatus,
      indexerUptime: uptime,
    };

    cacheService.set(cacheKey, stats, 2);

    const response: APIResponse<StatsResponse> = {
      success: true,
      data: stats,
    };

    res.json(response);

  } catch (error: any) {
    logger.error('Error fetching stats', { error: error.message });

    const response: APIResponse<null> = {
      success: false,
      error: 'Failed to fetch statistics',
    };

    res.status(500).json(response);
  }
});

/**
 * GET /api/v1/health
 * Health check endpoint
 */
router.get('/health', async (req: Request, res: Response) => {
  try {
    const status = await getIndexerStatus();
    
    const response = {
      status: status === 'running' ? 'healthy' : 'unhealthy',
      indexer: status,
      timestamp: new Date().toISOString(),
    };
    
    res.json(response);
    
  } catch (error: any) {
    logger.error('Error in health check', { error: error.message });
    
    res.status(500).json({
      status: 'unhealthy',
      error: error.message,
      timestamp: new Date().toISOString(),
    });
  }
});

function formatUptime(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  
  if (days > 0) return `${days}d ${hours % 24}h`;
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  if (minutes > 0) return `${minutes}m ${seconds % 60}s`;
  return `${seconds}s`;
}

async function getEstimatedTableCounts(): Promise<{ bridgeTransactions: number }> {
  const rows = await query<{ bridge_transactions: string }>(`
    SELECT (
      GREATEST(0, COALESCE((SELECT reltuples FROM pg_class WHERE oid = 'bridge_deposits'::regclass), 0)) +
      GREATEST(0, COALESCE((SELECT reltuples FROM pg_class WHERE oid = 'bridge_withdrawals'::regclass), 0))
    )::bigint AS bridge_transactions
  `);

  return {
    bridgeTransactions: Number(rows[0]?.bridge_transactions || 0),
  };
}

export default router;
