import { Router } from 'express';
import addressRoutes from './address.routes';
import transactionRoutes from './transaction.routes';
import blockRoutes from './block.routes';
import statsRoutes from './stats.routes';
import metricsRoutes from './metrics.routes';
import bridgeRoutes from './bridge.routes';
import eventsRoutes from './events.routes';
import faucetRoutes from './faucet.routes';
import { getIndexerStatus } from '../../database/queries/state';

const router = Router();

router.get(['/health', '/status'], async (_req, res) => {
  try {
    const indexerStatus = await getIndexerStatus();
    res.json({
      status: indexerStatus === 'running' ? 'healthy' : 'unhealthy',
      indexer: indexerStatus,
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    res.status(500).json({
      status: 'unhealthy',
      error: error.message,
      timestamp: new Date().toISOString(),
    });
  }
});

// Mount routes
router.use('/address', addressRoutes);
router.use('/transaction', transactionRoutes);
router.use('/block', blockRoutes);
router.use('/stats', statsRoutes);
router.use('/metrics', metricsRoutes);
router.use('/bridge', bridgeRoutes);
router.use('/events', eventsRoutes);
router.use('/faucet', faucetRoutes);

export default router;
