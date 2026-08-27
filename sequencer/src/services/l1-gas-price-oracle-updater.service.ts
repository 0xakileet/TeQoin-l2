import { ethers } from 'ethers';
import { Config } from '../types';
import { logger, logService } from '../utils/logger';

const ORACLE_ABI = [
  'function setL1GasData(uint256 l1BaseFee,uint256 l1BlobBaseFee,uint256 compressionRatio) external',
  'function getOracleData() external view returns (uint256 l1BaseFee,uint256 l1BlobBaseFee,uint256 scalar,uint256 compressionRatio,uint256 lastUpdateBlock,uint256 l1BaseFeeScalar,uint256 l1BlobBaseFeeScalar,bool useBlobPricing)',
  'function sequencer() external view returns (address)',
  'event L1GasDataUpdated(uint256 oldL1BaseFee,uint256 newL1BaseFee,uint256 oldL1BlobBaseFee,uint256 newL1BlobBaseFee,uint256 oldCompressionRatio,uint256 newCompressionRatio,uint256 oldScalar,uint256 newScalar,uint256 updateBlock)',
];

const DEFAULT_BLOB_BASE_FEE_WEI = ethers.parseUnits('1', 'gwei');
const UPDATE_INTERVAL_MS = Math.max(
  5_000,
  parseInt(process.env.L1_GAS_PRICE_ORACLE_UPDATE_INTERVAL_MS || '12000', 10)
);
const COMPRESSION_RATIO = BigInt(process.env.L1_GAS_PRICE_ORACLE_COMPRESSION_RATIO || '500000');
const TX_GAS_LIMIT = BigInt(process.env.L1_GAS_PRICE_ORACLE_UPDATE_GAS_LIMIT || '120000');
const MIN_BASE_FEE_WEI = 1n;

export class L1GasPriceOracleUpdaterService {
  private l1Provider: ethers.JsonRpcProvider | null = null;
  private l2Provider: ethers.JsonRpcProvider | null = null;
  private signer: ethers.Wallet | null = null;
  private oracle: ethers.Contract | null = null;
  private intervalId: NodeJS.Timeout | null = null;
  private isRunning = false;
  private isUpdating = false;
  private lastObservedL1Block = 0;
  private lastTxHash: string | null = null;
  private lastUpdateError: string | null = null;
  private lastUpdatedAt: Date | null = null;

  constructor(private readonly config: Config) {}

  async start(): Promise<void> {
    const oracleAddress = this.config.l2.contracts.l1GasPriceOracle;
    if (!oracleAddress) {
      logService('L1-GAS-ORACLE', 'Disabled: L1_GAS_PRICE_ORACLE_ADDRESS is not configured');
      return;
    }

    this.l1Provider = new ethers.JsonRpcProvider(this.config.l1.rpcUrl);
    this.l2Provider = new ethers.JsonRpcProvider(this.config.l2.rpcUrl);
    const updaterPrivateKey = process.env.L1_GAS_PRICE_ORACLE_UPDATER_PRIVATE_KEY || this.config.sequencer.privateKey;
    this.signer = new ethers.Wallet(updaterPrivateKey, this.l2Provider);
    this.oracle = new ethers.Contract(oracleAddress, ORACLE_ABI, this.signer);

    const configuredSequencer = String(await this.oracle.sequencer()).toLowerCase();
    if (configuredSequencer !== this.signer.address.toLowerCase()) {
      this.lastUpdateError = `L1GasPriceOracle sequencer mismatch: oracle=${configuredSequencer}, service=${this.signer.address}`;
      logger.warn('L1 gas oracle updater disabled until oracle sequencer is updated', {
        oracleSequencer: configuredSequencer,
        serviceUpdater: this.signer.address,
      });
      return;
    }

    this.isRunning = true;
    try {
      await this.updateOnce('startup');
    } catch (error) {
      this.lastUpdateError = error instanceof Error ? error.message : String(error);
      logger.warn('L1 gas oracle startup update failed; service will retry on interval', {
        error: this.lastUpdateError,
      });
    }
    this.intervalId = setInterval(() => {
      this.updateOnce('interval').catch((error) => {
        this.lastUpdateError = error instanceof Error ? error.message : String(error);
        logger.error('L1 gas oracle update loop failed', { error: this.lastUpdateError });
      });
    }, UPDATE_INTERVAL_MS);

    logService('L1-GAS-ORACLE', 'Started', {
      oracleAddress,
      updater: this.signer.address,
      updateIntervalMs: UPDATE_INTERVAL_MS,
      compressionRatio: COMPRESSION_RATIO.toString(),
    });
  }

  async stop(): Promise<void> {
    this.isRunning = false;
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    logService('L1-GAS-ORACLE', 'Stopped');
  }

  isActive(): boolean {
    return this.isRunning;
  }

  getHealth() {
    return {
      active: this.isRunning,
      lastObservedL1Block: this.lastObservedL1Block,
      lastTxHash: this.lastTxHash,
      lastUpdatedAt: this.lastUpdatedAt,
      lastUpdateError: this.lastUpdateError,
    };
  }

  private async updateOnce(reason: 'startup' | 'interval'): Promise<void> {
    if (!this.isRunning && reason !== 'startup') return;
    if (this.isUpdating) return;

    this.isUpdating = true;
    try {
      const l1Block = await this.l1Provider!.getBlock('latest');
      if (!l1Block) throw new Error('L1 latest block unavailable');
      if (reason === 'interval' && l1Block.number <= this.lastObservedL1Block) return;

      const l1BaseFee = l1Block.baseFeePerGas && l1Block.baseFeePerGas > 0n
        ? l1Block.baseFeePerGas
        : MIN_BASE_FEE_WEI;
      const l1BlobBaseFee = await this.getBlobBaseFee();

      await this.oracle!.setL1GasData.staticCall(l1BaseFee, l1BlobBaseFee, COMPRESSION_RATIO);
      const tx = await this.oracle!.setL1GasData(l1BaseFee, l1BlobBaseFee, COMPRESSION_RATIO, {
        gasLimit: TX_GAS_LIMIT,
      });

      this.lastObservedL1Block = l1Block.number;
      this.lastTxHash = tx.hash;
      logService('L1-GAS-ORACLE', 'Update tx sent', {
        reason,
        l1BlockNumber: l1Block.number,
        l1BaseFee: l1BaseFee.toString(),
        l1BlobBaseFee: l1BlobBaseFee.toString(),
        compressionRatio: COMPRESSION_RATIO.toString(),
        txHash: tx.hash,
      });

      const receipt = await tx.wait(1);
      if (!receipt || receipt.status !== 1) {
        throw new Error(`Oracle update transaction failed: ${tx.hash}`);
      }

      this.lastUpdatedAt = new Date();
      this.lastUpdateError = null;
      logService('L1-GAS-ORACLE', 'Update confirmed', {
        l1BlockNumber: l1Block.number,
        l2BlockNumber: receipt.blockNumber,
        gasUsed: receipt.gasUsed.toString(),
        txHash: receipt.hash,
      });
    } finally {
      this.isUpdating = false;
    }
  }

  private async getBlobBaseFee(): Promise<bigint> {
    try {
      const raw = await this.l1Provider!.send('eth_blobBaseFee', []);
      const parsed = BigInt(raw);
      return parsed > 0n ? parsed : DEFAULT_BLOB_BASE_FEE_WEI;
    } catch (error) {
      logger.debug('L1 blob base fee unavailable, using default fallback', {
        fallback: DEFAULT_BLOB_BASE_FEE_WEI.toString(),
      });
      return DEFAULT_BLOB_BASE_FEE_WEI;
    }
  }
}

export default L1GasPriceOracleUpdaterService;
