import * as dotenv from 'dotenv';
import { Config, SequencerError, ErrorCode } from '../types';
import { logger } from '../utils/logger';
import { firstRuleL2Block } from '../services/testnet-hardfork-activation';

// Load environment variables
dotenv.config();

// ═══════════════════════════════════════════════════════
// CONFIGURATION LOADER
// ═══════════════════════════════════════════════════════

/**
 * Load and validate configuration from environment variables
 */
export function loadConfig(): Config {
  logger.info('Loading configuration...');
  
  try {
    const config: Config = {
      l1: {
        rpcUrl: requireEnv('L1_RPC_URL'),
        wsUrl: requireEnv('L1_WS_URL'),
        chainId: parseInt(requireEnv('L1_CHAIN_ID')),
        diamondAddress: requireEnv('L1_DIAMOND_ADDRESS'),
      },
      
      l2: {
        rpcUrl: requireEnv('L2_RPC_URL'),
        wsUrl: requireEnv('L2_WS_URL'),
        chainId: parseInt(requireEnv('L2_CHAIN_ID')),
        contracts: {
          teqToken: requireEnv('L2_TEQTOKEN_ADDRESS'),
          bridge: requireEnv('L2_BRIDGE_ADDRESS'),
          staking: requireEnv('L2_STAKING_ADDRESS'),
          l1GasPriceOracle: process.env.L1_GAS_PRICE_ORACLE_ADDRESS,
        },
        engineUrl: requireEnv('L2_ENGINE_URL') || 'http://localhost:8552',
        jwtSecretPath: process.env.L2_JWT_SECRET_PATH || '/root/optimistic-rollup/infrastructure/docker/jwt.hex',
      },
      
      sequencer: {
        address: requireEnv('SEQUENCER_ADDRESS'),
        privateKey: requireEnv('SEQUENCER_PRIVATE_KEY'),
        withdrawalQuarantineSenders: parseAddressList(
          process.env.WITHDRAWAL_QUARANTINE_SENDERS || ''
        ),
      },
      
      batch: {
        size: parseInt(process.env.BATCH_SIZE || '100'),
        interval: parseInt(process.env.BATCH_INTERVAL || '500'),
        gasLimit: parseInt(process.env.BATCH_GAS_LIMIT || '3000000'),
      },
      
      database: {
        url: requireEnv('DATABASE_URL'),
      },
      
      logging: {
        level: process.env.LOG_LEVEL || 'info',
        file: process.env.LOG_FILE || './logs/sequencer.log',
      },
      
      healthCheck: {
        port: parseInt(process.env.HEALTH_CHECK_PORT || '3000'),
      },
      
      retry: {
        attempts: parseInt(process.env.RETRY_ATTEMPTS || '3'),
        delay: parseInt(process.env.RETRY_DELAY || '5000'),
      },
      
      maxConcurrentDeposits: parseInt(process.env.MAX_CONCURRENT_DEPOSITS || '5'),
      depositBacklogSlots: parseInt(process.env.DEPOSIT_BACKLOG_SLOTS || '0'),
      l1Origin: {
        mode: parseL1OriginMode(process.env.L1_ORIGIN_MODE || 'legacy-eoa'),
        activationL2Block: parseBigIntEnv('L1_ORIGIN_ACTIVATION_L2_BLOCK', 0n),
        scanStartL1Block: parseBigIntEnv('L1_ORIGIN_SCAN_START_L1_BLOCK', 0n),
        anchorL1BlockHash: process.env.L1_ORIGIN_ANCHOR_L1_BLOCK_HASH || ZERO_HASH,
        settlementAddress:
          process.env.L1_ORIGIN_SETTLEMENT_ADDRESS || requireEnv('L1_DIAMOND_ADDRESS'),
        l2BridgeAddress:
          process.env.L1_ORIGIN_L2_BRIDGE_ADDRESS || requireEnv('L2_BRIDGE_ADDRESS'),
        forcedQueueStart: parseBigIntEnv('L1_ORIGIN_FORCED_QUEUE_START', 0n),
        maxScanBlocks: parseIntegerEnv('L1_ORIGIN_MAX_SCAN_BLOCKS', 128),
        maxBlockGasLimit: parseBigIntEnv('L1_ORIGIN_MAX_BLOCK_GAS', 10_000_000n),
        maxTransactionsPerBlock: parseIntegerEnv('L1_ORIGIN_MAX_TRANSACTIONS_PER_BLOCK', 256),
        pollIntervalMs: parseIntegerEnv('L1_ORIGIN_POLL_INTERVAL_MS', 12_000),
        nativeCorePath: process.env.TEQOIN_CORE_NATIVE_PATH || '/data/TeQoin/teqoin-core',
        traceRpcUrl: process.env.L2_INTERNAL_TRACE_RPC_URL || requireEnv('L2_RPC_URL'),
        finalityMode: parseL1FinalityMode(process.env.L1_FINALITY_MODE || 'rpc-label'),
        heliosRpcUrl: optionalEnv('L1_HELIOS_RPC_URL'),
        finalityMaxAgeSeconds: parseIntegerEnv('L1_FINALITY_MAX_AGE_SECONDS', 1_800),
      },
      settlement: {
        mode: parseSettlementMode(process.env.BATCH_SETTLEMENT_MODE || 'legacy'),
        epochId: process.env.TESTNET_HARDFORK_EPOCH_ID || 'legacy',
        activationL2Block: parseBigIntEnv('TESTNET_HARDFORK_ACTIVATION_L2_BLOCK', 0n),
        systemConfigAddress: optionalEnv('CANDIDATE_SYSTEM_CONFIG_ADDRESS'),
        l2MessagePasserAddress: optionalEnv('CANDIDATE_L2_MESSAGE_PASSER_ADDRESS'),
        nativeCorePath: process.env.TEQOIN_CORE_NATIVE_PATH || '/data/TeQoin/teqoin-core',
        checkpointManifestPath: optionalEnv('TESTNET_HARDFORK_CHECKPOINT_PATH'),
        checkpointManifestHash: optionalEnv('TESTNET_HARDFORK_CHECKPOINT_HASH'),
        confirmations: parseIntegerEnv('CANDIDATE_L1_CONFIRMATIONS', 3),
        pollIntervalMs: parseIntegerEnv('CANDIDATE_BATCH_POLL_INTERVAL_MS', 12_000),
        receiptTimeoutMs: parseIntegerEnv('CANDIDATE_L1_RECEIPT_TIMEOUT_MS', 180_000),
        pendingTimeoutMs: parseIntegerEnv('CANDIDATE_L1_PENDING_TIMEOUT_MS', 300_000),
        gasSafetyBps: parseIntegerEnv('CANDIDATE_L1_GAS_SAFETY_BPS', 12_500),
        maxAttempts: parseIntegerEnv('CANDIDATE_L1_MAX_ATTEMPTS', 5),
      },
    };
    
    // Validate configuration
    validateConfig(config);
    
    logger.info('Configuration loaded successfully', {
      l1ChainId: config.l1.chainId,
      l2ChainId: config.l2.chainId,
      batchSize: config.batch.size,
    });
    
    return config;
  } catch (error: any) {
    const errorMessage = error?.message || String(error);
    logger.error('Failed to load configuration', { 
      error: errorMessage,
      stack: error?.stack,
      details: error
    });
    throw new SequencerError(
      `Configuration error: ${errorMessage}`,
      ErrorCode.CONFIG_ERROR,
      error
    );
  }
}

/**
 * Require environment variable (throw if missing)
 */
function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

/**
 * Validate configuration
 */
function validateConfig(config: Config): void {
  // Validate addresses (Ethereum format)
  const addresses = [
    config.l1.diamondAddress,
    config.l2.contracts.teqToken,
    config.l2.contracts.bridge,
    config.l2.contracts.staking,
    config.sequencer.address,
  ];

  if (config.l2.contracts.l1GasPriceOracle) {
    addresses.push(config.l2.contracts.l1GasPriceOracle);
  }
  
  for (const address of addresses) {
    if (!isValidAddress(address)) {
      throw new Error(`Invalid Ethereum address: ${address}`);
    }
  }

  for (const address of config.sequencer.withdrawalQuarantineSenders) {
    if (!isValidAddress(address)) {
      throw new Error(`Invalid withdrawal quarantine address: ${address}`);
    }
  }

  if (!isValidAddress(config.l1Origin.settlementAddress)) {
    throw new Error(`Invalid L1-origin settlement address: ${config.l1Origin.settlementAddress}`);
  }
  if (!isValidAddress(config.l1Origin.l2BridgeAddress)) {
    throw new Error(`Invalid L1-origin L2 bridge address: ${config.l1Origin.l2BridgeAddress}`);
  }
  if (config.l1Origin.mode !== 'legacy-eoa') {
    if (config.l1Origin.scanStartL1Block < 1n) {
      throw new Error('L1_ORIGIN_SCAN_START_L1_BLOCK must be at least 1');
    }
    if (!/^0x[a-fA-F0-9]{64}$/.test(config.l1Origin.anchorL1BlockHash)) {
      throw new Error('L1_ORIGIN_ANCHOR_L1_BLOCK_HASH must be a bytes32 hash');
    }
    const firstRuleBlock = firstRuleL2Block(config.l1Origin.activationL2Block);
    if (config.l1Origin.activationL2Block === 0n && config.settlement.mode === 'legacy') {
      throw new Error('Genesis-active L1-origin mode requires candidate V5 settlement');
    }
    if (
      config.settlement.mode === 'legacy'
      && (firstRuleBlock - 1n) % BigInt(config.batch.size) !== 0n
    ) {
      throw new Error('Legacy L1-origin activation must align with the legacy BATCH_SIZE boundary');
    }
    if (
      config.l1Origin.maxScanBlocks < 1 ||
      config.l1Origin.maxScanBlocks > 2048 ||
      config.l1Origin.maxTransactionsPerBlock < 2 ||
      config.l1Origin.maxTransactionsPerBlock > 256 ||
      config.l1Origin.maxBlockGasLimit < 42_000n ||
      config.l1Origin.maxBlockGasLimit > 100_000_000n ||
      config.l1Origin.pollIntervalMs < 1_000
    ) {
      throw new Error('Invalid bounded L1-origin derivation configuration');
    }
    if (!config.l1Origin.traceRpcUrl.startsWith('http')) {
      throw new Error('L2_INTERNAL_TRACE_RPC_URL must start with http or https');
    }
    if (
      (config.l1Origin.finalityMaxAgeSeconds ?? 1_800) < 64
      || (config.l1Origin.finalityMaxAgeSeconds ?? 1_800) > 86_400
    ) {
      throw new Error('L1_FINALITY_MAX_AGE_SECONDS must be between 64 and 86400');
    }
    if (config.l1Origin.finalityMode === 'helios') {
      if (!config.l1Origin.heliosRpcUrl || !isLoopbackHttpUrl(config.l1Origin.heliosRpcUrl)) {
        throw new Error('L1_HELIOS_RPC_URL must be an HTTP(S) loopback URL in Helios mode');
      }
    }
  }

  validateSettlementConfig(config);
  
  // Validate private key
  if (!isValidPrivateKey(config.sequencer.privateKey)) {
    throw new Error('Invalid private key format');
  }
  
  // Validate chain IDs
  if (config.l1.chainId === config.l2.chainId) {
    throw new Error('L1 and L2 chain IDs must be different');
  }
  
  // Validate batch size
  if (config.batch.size < 1 || config.batch.size > 1000) {
    throw new Error('Batch size must be between 1 and 1000');
  }
  
  // Validate URLs
  if (!config.l1.rpcUrl.startsWith('http')) {
    throw new Error('L1 RPC URL must start with http or https');
  }
  
  if (!config.l2.rpcUrl.startsWith('http')) {
    throw new Error('L2 RPC URL must start with http or https');
  }
}

/**
 * Check if string is valid Ethereum address
 */
function isValidAddress(address: string): boolean {
  return /^0x[a-fA-F0-9]{40}$/.test(address);
}

/**
 * Check if string is valid private key
 */
function isValidPrivateKey(key: string): boolean {
  return /^0x[a-fA-F0-9]{64}$/.test(key) || /^[a-fA-F0-9]{64}$/.test(key);
}

function parseAddressList(value: string): string[] {
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

const ZERO_HASH = `0x${'00'.repeat(32)}`;

function parseL1OriginMode(value: string): 'legacy-eoa' | 'shadow' | 'engine' {
  if (value === 'legacy-eoa' || value === 'shadow' || value === 'engine') {
    return value;
  }
  throw new Error(`Invalid L1_ORIGIN_MODE: ${value}`);
}

function parseL1FinalityMode(value: string): 'rpc-label' | 'helios' {
  if (value === 'rpc-label' || value === 'helios') return value;
  throw new Error(`Invalid L1_FINALITY_MODE: ${value}`);
}

function isLoopbackHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:')
      && (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]')
      && url.username === ''
      && url.password === ''
    );
  } catch {
    return false;
  }
}

function parseSettlementMode(
  value: string
): 'legacy' | 'candidate-v5-shadow' | 'candidate-v5-blob' {
  if (value === 'legacy' || value === 'candidate-v5-shadow' || value === 'candidate-v5-blob') {
    return value;
  }
  throw new Error(`Invalid BATCH_SETTLEMENT_MODE: ${value}`);
}

function optionalEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value || undefined;
}

function validateSettlementConfig(config: Config): void {
  const settlement = config.settlement;
  if (settlement.mode === 'legacy') return;

  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(settlement.epochId)) {
    throw new Error('TESTNET_HARDFORK_EPOCH_ID must be a safe 1-64 character identifier');
  }
  if (!settlement.systemConfigAddress || !isValidAddress(settlement.systemConfigAddress)) {
    throw new Error('CANDIDATE_SYSTEM_CONFIG_ADDRESS must be a valid address');
  }
  if (!settlement.l2MessagePasserAddress || !isValidAddress(settlement.l2MessagePasserAddress)) {
    throw new Error('CANDIDATE_L2_MESSAGE_PASSER_ADDRESS must be a valid address');
  }
  if (settlement.activationL2Block !== config.l1Origin.activationL2Block) {
    throw new Error('Candidate settlement and L1-origin activation blocks must match exactly');
  }
  if (config.l1Origin.mode !== 'engine') {
    throw new Error('Candidate V5 settlement requires L1_ORIGIN_MODE=engine');
  }
  if (
    settlement.confirmations < 1
    || settlement.confirmations > 128
    || settlement.pollIntervalMs < 1_000
    || settlement.receiptTimeoutMs < 10_000
    || settlement.pendingTimeoutMs < settlement.receiptTimeoutMs
    || settlement.gasSafetyBps < 10_000
    || settlement.gasSafetyBps > 30_000
    || settlement.maxAttempts < 1
    || settlement.maxAttempts > 20
  ) {
    throw new Error('Invalid bounded candidate settlement configuration');
  }

  if (settlement.mode === 'candidate-v5-blob') {
    if ((process.env.L1_DA_MODE || 'none').trim().toLowerCase() !== 'blob') {
      throw new Error('candidate-v5-blob requires L1_DA_MODE=blob');
    }
    if (!settlement.checkpointManifestPath || !settlement.checkpointManifestHash) {
      throw new Error('Candidate Blob mode requires a pinned checkpoint path and hash');
    }
    if (!/^0x[a-fA-F0-9]{64}$/.test(settlement.checkpointManifestHash)) {
      throw new Error('TESTNET_HARDFORK_CHECKPOINT_HASH must be bytes32');
    }
    if (!['1', 'true', 'yes', 'on'].includes((process.env.TESTNET_HARDFORK_APPROVED || '').toLowerCase())) {
      throw new Error('Candidate Blob mode requires explicit TESTNET_HARDFORK_APPROVED=true');
    }
    if (config.l1Origin.finalityMode !== 'helios') {
      throw new Error('Candidate Blob mode requires L1_FINALITY_MODE=helios');
    }
  }
}

function parseBigIntEnv(name: string, fallback: bigint): bigint {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  try {
    const value = BigInt(raw);
    if (value < 0n) throw new Error('negative');
    return value;
  } catch {
    throw new Error(`${name} must be a non-negative integer`);
  }
}

function parseIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative safe integer`);
  }
  return value;
}

// Export singleton config
let cachedConfig: Config | null = null;

export function getConfig(): Config {
  if (!cachedConfig) {
    cachedConfig = loadConfig();
  }
  return cachedConfig;
}

export default getConfig;
