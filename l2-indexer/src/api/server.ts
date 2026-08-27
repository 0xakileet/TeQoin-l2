import express, { Express } from 'express';
import helmet from 'helmet';
import compression from 'compression';
import { corsMiddleware } from './middleware/cors';
import { apiLimiter } from './middleware/rate-limit';
import { errorHandler, notFoundHandler } from './middleware/error-handler';
import routes from './routes';
import config from '../config';
import logger from '../utils/logger';
import { getIndexerStatus } from '../database/queries/state';

export class APIServer {
  private app: Express;
  private server: any;
  
  constructor() {
    this.app = express();
    if (process.env.TRUST_PROXY) {
      const trustProxy = process.env.TRUST_PROXY === 'true'
        ? true
        : Number.isNaN(Number(process.env.TRUST_PROXY))
          ? process.env.TRUST_PROXY
          : Number(process.env.TRUST_PROXY);
      this.app.set('trust proxy', trustProxy);
    }
    // Ensure bigint fields from indexed data are JSON-safe in API responses.
    this.app.set('json replacer', (_key: string, value: unknown) =>
      typeof value === 'bigint' ? value.toString() : value
    );
    this.setupMiddleware();
    this.setupRoutes();
    this.setupErrorHandlers();
  }
  
  private setupMiddleware(): void {
    // Security
    this.app.use(helmet({
      // This API is intentionally consumed cross-origin by the block explorer
      // and backend services. Keep security headers, but avoid browser-side
      // same-origin resource policy blocking/reset-looking failures.
      crossOriginResourcePolicy: false,
      crossOriginOpenerPolicy: false,
    }));
    
    // CORS
    this.app.use(corsMiddleware);
    
    // Compression
    this.app.use(compression());
    
    // Body parsing
    this.app.use(express.json({ limit: '256kb' }));
    this.app.use(express.urlencoded({ extended: true, limit: '256kb' }));
    
    // Rate limiting
    this.app.use('/api/', apiLimiter);
    
    // Request logging
    this.app.use((req, res, next) => {
      logger.debug('API Request', {
        method: req.method,
        path: req.path,
        ip: req.ip,
      });
      next();
    });
  }
  
  private setupRoutes(): void {
    // Health/status checks (no rate limit)
    this.app.get(['/health', '/status'], async (req, res) => {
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
    
    // API v1 routes
    this.app.use('/api/v1', routes);
    
    // Root redirect
    this.app.get('/', (req, res) => {
      res.json({
        name: 'TeQoin L2 Indexer API',
        version: '1.0.0',
        endpoints: {
          health: '/health',
          stats: '/api/v1/stats',
          metrics: '/api/v1/metrics/dashboard',
          address: '/api/v1/address/:address/transactions',
          latestTransactions: '/api/v1/transaction/latest',
          transaction: '/api/v1/transaction/:hash',
          latestBlocks: '/api/v1/block/recent',
          bridgeLatest: '/api/v1/bridge/latest',
          bridgeById: '/api/v1/bridge/:bridgeId',
          eventReplay: '/api/v1/events/replay',
          faucetClaims: '/api/v1/faucet/claims/latest',
          addressBridgeHistory: '/api/v1/address/:address/bridge-history',
          block: '/api/v1/block/:numberOrHash',
        },
      });
    });
  }
  
  private setupErrorHandlers(): void {
    // 404 handler
    this.app.use(notFoundHandler);
    
    // Error handler
    this.app.use(errorHandler);
  }
  
  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        this.server = this.app.listen(config.api.port, config.api.host, () => {
          logger.info('API Server started', {
            host: config.api.host,
            port: config.api.port,
            url: `http://${config.api.host}:${config.api.port}`,
          });
          resolve();
        });
        
        this.server.on('error', (error: Error) => {
          logger.error('API Server error', { error: error.message });
          reject(error);
        });
        
      } catch (error) {
        reject(error);
      }
    });
  }
  
  async stop(): Promise<void> {
    return new Promise((resolve) => {
      if (this.server) {
        this.server.close(() => {
          logger.info('API Server stopped');
          resolve();
        });
      } else {
        resolve();
      }
    });
  }
  
  getApp(): Express {
    return this.app;
  }
}
