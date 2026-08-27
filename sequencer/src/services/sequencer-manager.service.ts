import { Config, ServiceStatus, ServiceState, SequencerStats } from '../types';
import { logger, logService } from '../utils/logger';
import { getStats } from '../database/models';
import { L1ListenerService } from './l1-listener.service';
import { L2ProcessorService } from './l2-processor.service';
import { L2WithdrawalListenerService } from './l2-withdrawal-listener.service';
import { BatchSubmitterService } from './batch-submitter.service';
import { WithdrawalFinalizerService } from './withdrawal-finalizer.service';
import BlockBuilderService from './block-builder.service';
import L1GasPriceOracleUpdaterService from './l1-gas-price-oracle-updater.service';
import L1OriginDerivationService from './l1-origin-derivation.service';
import { CandidateBatchSubmitterService } from './candidate-batch-submitter.service';
import { buildSequencerServicePlan, SequencerServicePlan } from './sequencer-service-plan';
import { ethers } from 'ethers';


// ═══════════════════════════════════════════════════════
// SEQUENCER MANAGER SERVICE
// Purpose: Orchestrate all services
// ═══════════════════════════════════════════════════════

export class SequencerManagerService {
  private blockBuilder: BlockBuilderService;
  private l1Listener: L1ListenerService;
  private l2Processor: L2ProcessorService;
  private l2WithdrawalListener: L2WithdrawalListenerService;
  private batchSubmitter: BatchSubmitterService;
  private candidateBatchSubmitter: CandidateBatchSubmitterService | null;
  private withdrawalFinalizer: WithdrawalFinalizerService;
  private l1GasPriceOracleUpdater: L1GasPriceOracleUpdaterService;
  private l1Origin: L1OriginDerivationService;
  private readonly servicePlan: SequencerServicePlan;
  
  private serviceStatus: ServiceStatus = {
    l1Listener: ServiceState.STOPPED,
    l2Processor: ServiceState.STOPPED,
    l2WithdrawalListener: ServiceState.STOPPED,
    batchSubmitter: ServiceState.STOPPED,
    withdrawalFinalizer: ServiceState.STOPPED,
    l1GasPriceOracleUpdater: ServiceState.STOPPED,
    l1Origin: ServiceState.STOPPED,
  };
  
  private startTime: Date = new Date();
  
  constructor(private config: Config) {
    this.servicePlan = buildSequencerServicePlan(config);
    this.l1Origin = new L1OriginDerivationService(config);
    this.blockBuilder = new BlockBuilderService(config, this.l1Origin);
    this.l1Listener = new L1ListenerService(config);
    this.l2Processor = new L2ProcessorService(config);
    this.l2WithdrawalListener = new L2WithdrawalListenerService(config);
    this.batchSubmitter = new BatchSubmitterService(config);
    this.candidateBatchSubmitter = config.settlement.mode === 'legacy'
      ? null
      : new CandidateBatchSubmitterService(config);
    this.withdrawalFinalizer = new WithdrawalFinalizerService(config);
    this.l1GasPriceOracleUpdater = new L1GasPriceOracleUpdaterService(config);
  }
  
  /**
   * Start all services
   */
  async startAll(): Promise<void> {
    logService('SEQUENCER-MANAGER', '═══════════════════════════════════════');
    logService('SEQUENCER-MANAGER', '🚀 STARTING SEQUENCER SERVICE');
    logService('SEQUENCER-MANAGER', '═══════════════════════════════════════');
    
    try {
      const headProvider = new ethers.JsonRpcProvider(this.config.l2.rpcUrl);
      const currentL2Head = BigInt(await headProvider.getBlockNumber());
      await headProvider.destroy();

      if (this.servicePlan.deterministicL1Origin) {
        logService('SEQUENCER-MANAGER', 'Starting deterministic L1 Origin Derivation...');
        this.serviceStatus.l1Origin = ServiceState.STARTING;
        await this.l1Origin.start(currentL2Head);
        this.serviceStatus.l1Origin = ServiceState.RUNNING;
      }

      // Candidate settlement must recover or release any durable batch seal
      // before the producer is allowed to construct the next L2 block.
      if (this.servicePlan.candidateBatchSubmitter && this.candidateBatchSubmitter) {
        logService('SEQUENCER-MANAGER', 'Starting Candidate Batch Submitter...');
        this.serviceStatus.batchSubmitter = ServiceState.STARTING;
        await this.candidateBatchSubmitter.start();
      }

      // Start Block Builder
      logService('SEQUENCER-MANAGER', 'Starting Block Builder...');
      await this.blockBuilder.start();
      if (this.servicePlan.legacyDepositListener && this.servicePlan.legacyDepositProcessor) {
        // Shadow mode deliberately keeps the legacy path active for comparison.
        logService('SEQUENCER-MANAGER', 'Starting L1 Listener...');
        this.serviceStatus.l1Listener = ServiceState.STARTING;
        await this.l1Listener.start();
        this.serviceStatus.l1Listener = ServiceState.RUNNING;

        logService('SEQUENCER-MANAGER', 'Starting L2 Processor...');
        this.serviceStatus.l2Processor = ServiceState.STARTING;
        await this.l2Processor.start();
        this.serviceStatus.l2Processor = ServiceState.RUNNING;
      } else {
        logService('SEQUENCER-MANAGER', 'Legacy EOA deposit path disabled by Engine origin mode');
      }
      
      if (this.servicePlan.legacyWithdrawalListener) {
        logService('SEQUENCER-MANAGER', 'Starting L2 Withdrawal Listener...');
        this.serviceStatus.l2WithdrawalListener = ServiceState.STARTING;
        await this.l2WithdrawalListener.start();
        this.serviceStatus.l2WithdrawalListener = ServiceState.RUNNING;
      } else {
        logService('SEQUENCER-MANAGER', 'Legacy withdrawal listener disabled for WithdrawalMessage V3');
      }

      // Start L1 Gas Price Oracle Updater
      logService('SEQUENCER-MANAGER', 'Starting L1 Gas Price Oracle Updater...');
      this.serviceStatus.l1GasPriceOracleUpdater = ServiceState.STARTING;
      await this.l1GasPriceOracleUpdater.start();
      this.serviceStatus.l1GasPriceOracleUpdater = this.config.l2.contracts.l1GasPriceOracle
        ? ServiceState.RUNNING
        : ServiceState.STOPPED;
      
      // Start Batch Submitter
      logService('SEQUENCER-MANAGER', 'Starting Batch Submitter...');
      this.serviceStatus.batchSubmitter = ServiceState.STARTING;
      if (this.servicePlan.legacyBatchSubmitter) {
        // Legacy remains authoritative during V5 shadow comparison.
        await this.batchSubmitter.start();
      }
      this.serviceStatus.batchSubmitter = ServiceState.RUNNING;

      if (this.servicePlan.legacyWithdrawalFinalizer) {
        logService('SEQUENCER-MANAGER', 'Starting Withdrawal Finalizer...');
        this.serviceStatus.withdrawalFinalizer = ServiceState.STARTING;
        await this.withdrawalFinalizer.start();
        this.serviceStatus.withdrawalFinalizer = ServiceState.RUNNING;
      } else {
        logService('SEQUENCER-MANAGER', 'Legacy bytes32 withdrawal finalizer disabled for candidate settlement');
      }
      
      logService('SEQUENCER-MANAGER', '═══════════════════════════════════════');
      logService('SEQUENCER-MANAGER', '✅ ALL SERVICES STARTED SUCCESSFULLY');
      logService('SEQUENCER-MANAGER', '═══════════════════════════════════════');
      
      this.startHealthCheckMonitor();
      
    } catch (error) {
      logService('SEQUENCER-MANAGER', 'Failed to start services', { error });
      this.updateErrorStates();
      throw error;
    }
  }
  
  /**
   * Stop all services
   */
  async stopAll(): Promise<void> {
    logService('SEQUENCER-MANAGER', '═══════════════════════════════════════');
    logService('SEQUENCER-MANAGER', '🛑 STOPPING SEQUENCER SERVICE');
    logService('SEQUENCER-MANAGER', '═══════════════════════════════════════');
    
    try {
      // Stop Block Builder first
      logService('SEQUENCER-MANAGER', 'Stopping Block Builder...');
      await this.blockBuilder.stop();
      if (this.servicePlan.deterministicL1Origin) {
        this.serviceStatus.l1Origin = ServiceState.STOPPING;
        await this.l1Origin.stop();
        this.serviceStatus.l1Origin = ServiceState.STOPPED;
      }
      // Stop Batch Submitter first
      logService('SEQUENCER-MANAGER', 'Stopping Batch Submitter...');
      this.serviceStatus.batchSubmitter = ServiceState.STOPPING;
      await Promise.all([
        !this.servicePlan.legacyBatchSubmitter
          ? Promise.resolve()
          : this.batchSubmitter.stop(),
        this.candidateBatchSubmitter?.stop() ?? Promise.resolve(),
      ]);
      this.serviceStatus.batchSubmitter = ServiceState.STOPPED;

      if (this.servicePlan.legacyWithdrawalFinalizer) {
        logService('SEQUENCER-MANAGER', 'Stopping Withdrawal Finalizer...');
        this.serviceStatus.withdrawalFinalizer = ServiceState.STOPPING;
        await this.withdrawalFinalizer.stop();
        this.serviceStatus.withdrawalFinalizer = ServiceState.STOPPED;
      }

      // Stop L1 Gas Price Oracle Updater
      logService('SEQUENCER-MANAGER', 'Stopping L1 Gas Price Oracle Updater...');
      this.serviceStatus.l1GasPriceOracleUpdater = ServiceState.STOPPING;
      await this.l1GasPriceOracleUpdater.stop();
      this.serviceStatus.l1GasPriceOracleUpdater = ServiceState.STOPPED;
      
      if (this.servicePlan.legacyWithdrawalListener) {
        logService('SEQUENCER-MANAGER', 'Stopping L2 Withdrawal Listener...');
        this.serviceStatus.l2WithdrawalListener = ServiceState.STOPPING;
        await this.l2WithdrawalListener.stop();
        this.serviceStatus.l2WithdrawalListener = ServiceState.STOPPED;
      }
      
      if (this.servicePlan.legacyDepositListener && this.servicePlan.legacyDepositProcessor) {
        logService('SEQUENCER-MANAGER', 'Stopping L2 Processor...');
        this.serviceStatus.l2Processor = ServiceState.STOPPING;
        await this.l2Processor.stop();
        this.serviceStatus.l2Processor = ServiceState.STOPPED;

        logService('SEQUENCER-MANAGER', 'Stopping L1 Listener...');
        this.serviceStatus.l1Listener = ServiceState.STOPPING;
        await this.l1Listener.stop();
        this.serviceStatus.l1Listener = ServiceState.STOPPED;
      }
      
      logService('SEQUENCER-MANAGER', '═══════════════════════════════════════');
      logService('SEQUENCER-MANAGER', '✅ ALL SERVICES STOPPED');
      logService('SEQUENCER-MANAGER', '═══════════════════════════════════════');
      
    } catch (error) {
      logService('SEQUENCER-MANAGER', 'Error while stopping services', { error });
      throw error;
    }
  }
  
  /**
   * Get service status
   */
  getServiceStatus(): ServiceStatus {
    return { ...this.serviceStatus };
  }
  
  /**
   * Get statistics
   */
  async getStats(): Promise<SequencerStats> {
    return await getStats();
  }
  
  /**
   * Get uptime in seconds
   */
  getUptime(): number {
    return Math.floor((Date.now() - this.startTime.getTime()) / 1000);
  }

  getRelayerHealth() {
    return {
      status: this.serviceStatus.withdrawalFinalizer,
      legacyWithdrawalAutomationEnabled: this.servicePlan.legacyWithdrawalFinalizer,
      ...this.withdrawalFinalizer.getHealth(),
      l1GasPriceOracleUpdater: this.l1GasPriceOracleUpdater.getHealth(),
    };
  }
  
  /**
   * Check overall health
   */
  isHealthy(): boolean {
    const legacyHealthy = !this.servicePlan.legacyDepositListener
      || (
        this.serviceStatus.l1Listener === ServiceState.RUNNING
        && this.serviceStatus.l2Processor === ServiceState.RUNNING
      );
    const originHealthy = !this.servicePlan.deterministicL1Origin
      || this.serviceStatus.l1Origin === ServiceState.RUNNING;
    return (
      legacyHealthy &&
      originHealthy &&
      (!this.servicePlan.legacyWithdrawalListener
        || this.serviceStatus.l2WithdrawalListener === ServiceState.RUNNING) &&
      this.serviceStatus.batchSubmitter === ServiceState.RUNNING &&
      (!this.servicePlan.legacyWithdrawalFinalizer
        || this.serviceStatus.withdrawalFinalizer === ServiceState.RUNNING) &&
      (!this.config.l2.contracts.l1GasPriceOracle ||
        this.serviceStatus.l1GasPriceOracleUpdater === ServiceState.RUNNING)
    );
  }
  
  /**
   * Update all service states to ERROR
   */
  private updateErrorStates(): void {
    if (this.servicePlan.legacyDepositListener && !this.l1Listener.isActive()) {
      this.serviceStatus.l1Listener = ServiceState.ERROR;
    }
    if (this.servicePlan.legacyDepositProcessor && !this.l2Processor.isActive()) {
      this.serviceStatus.l2Processor = ServiceState.ERROR;
    }
    if (this.servicePlan.legacyWithdrawalListener && !this.l2WithdrawalListener.isActive()) {
      this.serviceStatus.l2WithdrawalListener = ServiceState.ERROR;
    }
    const legacyBatchHealthy = !this.servicePlan.legacyBatchSubmitter
      || this.batchSubmitter.isActive();
    const candidateBatchHealthy = !this.candidateBatchSubmitter
      || this.candidateBatchSubmitter.isActive();
    if (!legacyBatchHealthy || !candidateBatchHealthy) {
      this.serviceStatus.batchSubmitter = ServiceState.ERROR;
    }
    if (this.servicePlan.legacyWithdrawalFinalizer && !this.withdrawalFinalizer.isActive()) {
      this.serviceStatus.withdrawalFinalizer = ServiceState.ERROR;
    }
    if (this.config.l2.contracts.l1GasPriceOracle && !this.l1GasPriceOracleUpdater.isActive()) {
      this.serviceStatus.l1GasPriceOracleUpdater = ServiceState.ERROR;
    }
    if (this.servicePlan.deterministicL1Origin && !this.l1Origin.isActive()) {
      this.serviceStatus.l1Origin = ServiceState.ERROR;
    }
  }
  
  /**
   * Start health check monitor (every minute)
   */
  private startHealthCheckMonitor(): void {
    setInterval(() => {
      if (!this.isHealthy()) {
        logger.warn('Some services are not healthy', {
          status: this.serviceStatus,
        });
      } else {
        logService('SEQUENCER-MANAGER', 'Health check: All services running');
      }
    }, 60000); // Every minute
  }
}

export default SequencerManagerService;
