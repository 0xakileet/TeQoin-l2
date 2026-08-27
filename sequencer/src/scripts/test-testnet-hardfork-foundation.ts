import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { ethers } from 'ethers';
import {
  allBlobLifecycleStates,
  assertBlobLifecycleTransition,
  canBlobLifecycleTransition,
  isBroadcastBlobLifecycleState,
  isTerminalBlobLifecycleState,
} from '../services/candidate-blob-lifecycle';
import {
  TESTNET_CHECKPOINT_SCHEMA,
  TestnetHardforkCheckpointUnsigned,
  hashAccountProof,
  signCheckpoint,
  verifyCheckpoint,
} from '../services/testnet-hardfork-checkpoint';
import { BatchArtifactStore } from '../services/batch-artifact-store.service';
import { buildSequencerServicePlan } from '../services/sequencer-service-plan';
import { unwrapCandidateBatchRecordResult } from '../services/candidate-settlement-abi';

let assertions = 0;
function ok(condition: unknown, message: string): void {
  assertions += 1;
  if (!condition) throw new Error(message);
}

function throws(fn: () => unknown, pattern: RegExp, message: string): void {
  assertions += 1;
  try {
    fn();
  } catch (error) {
    if (pattern.test(error instanceof Error ? error.message : String(error))) return;
    throw error;
  }
  throw new Error(message);
}

async function main(): Promise<void> {
  testLifecycleMatrix();
  testServiceActivationMatrix();
  testCandidateTupleDecoder();

  const validPath = ['CREATED', 'SIGNED', 'SENT', 'MINED', 'CONFIRMED', 'VERIFIED'] as const;
  let current: typeof validPath[number] | null = null;
  for (const next of validPath) {
    assertBlobLifecycleTransition(current, next);
    current = next;
    ok(true, `valid lifecycle transition to ${next}`);
  }
  throws(() => assertBlobLifecycleTransition(null, 'SENT'), /must begin at CREATED/, 'SENT cannot be first');
  throws(() => assertBlobLifecycleTransition('SENT', 'SIGNED'), /Invalid blob lifecycle/, 'SENT cannot regress to SIGNED');
  throws(() => assertBlobLifecycleTransition('VERIFIED', 'FAILED_RETRYABLE'), /Invalid blob lifecycle/, 'VERIFIED must be terminal');
  assertBlobLifecycleTransition('SENT', 'FAILED_RETRYABLE');
  assertBlobLifecycleTransition('FAILED_RETRYABLE', 'CREATED');
  ok(isTerminalBlobLifecycleState('VERIFIED'), 'VERIFIED is terminal');
  ok(isTerminalBlobLifecycleState('FAILED_FATAL'), 'FAILED_FATAL is terminal');
  ok(!isTerminalBlobLifecycleState('CONFIRMED'), 'CONFIRMED waits for independent verification');
  ok(isBroadcastBlobLifecycleState('SENT'), 'SENT is broadcast');
  ok(!isBroadcastBlobLifecycleState('SIGNED'), 'SIGNED is not yet broadcast');
  ok(allBlobLifecycleStates().length === 8, 'all eight lifecycle states are enumerated');

  const checkpointKey = ethers.Wallet.createRandom().privateKey;
  const signer = new ethers.Wallet(checkpointKey).address.toLowerCase();
  const unsigned: TestnetHardforkCheckpointUnsigned = {
    schema: TESTNET_CHECKPOINT_SCHEMA,
    epochId: 'testnet-v5-fixture',
    legacyEpoch: {
      label: 'legacy-fixture',
      l2ChainId: '420377',
      firstBlock: '0',
      terminalBlock: '999',
      terminalBlockHash: hash('terminal-block'),
      terminalStateRoot: hash('terminal-state'),
      terminalTimestamp: '1800000000',
      historyAvailability: 'legacy-explorer-and-archive-only',
    },
    postFork: {
      activationL2Block: '1000',
      l1ChainId: '11155111',
      settlementContract: address(1),
      systemConfig: address(2),
      systemConfigVersion: '1',
      systemConfigHash: hash('system-config'),
      l2Bridge: address(3),
      l2MessagePasser: address(4),
      l2MessagePasserCodeHash: hash('message-passer-code'),
      l2MessagePasserStorageRoot: hash('message-passer-storage'),
      headerVersion: 5,
      codecVersion: 3,
      compressionVersion: 1,
      requiredDaModeFromBatchOne: 'blob',
    },
    l1Origin: {
      scanStartL1Block: '7000',
      scanStartL1ParentHash: hash('l1-origin-parent'),
      previousDepositSource: null,
      forcedQueueStart: '0',
      selectionPolicy: 'forced-reserved-then-deposit-fifo-v1',
      transactionOrder: 'deposit-then-forced-then-user-v1',
      userTransactionPolicy: 'fill-after-origin-v1',
    },
    proofBinding: {
      terminalBlockHash: hash('terminal-block'),
      messagePasserAccountProofHash: hashAccountProof(['0xc20101']),
    },
    createdAt: '2026-08-21T00:00:00.000Z',
    signer,
  };
  const checkpoint = await signCheckpoint(unsigned, checkpointKey);
  verifyCheckpoint(checkpoint, checkpoint.manifestHash);
  ok(checkpoint.manifestHash === checkpoint.manifestHash.toLowerCase(), 'checkpoint hash is canonical lowercase');
  ok(ethers.verifyMessage(ethers.getBytes(checkpoint.manifestHash), checkpoint.signature).toLowerCase() === signer, 'checkpoint signature recovers signer');
  throws(
    () => verifyCheckpoint({ ...checkpoint, manifestHash: hash('wrong') }),
    /manifest hash mismatch/,
    'checkpoint hash tampering rejected',
  );
  throws(
    () => verifyCheckpoint({
      ...checkpoint,
      postFork: { ...checkpoint.postFork, activationL2Block: '1001' },
    }),
    /terminal block \+ 1/,
    'checkpoint activation gap rejected',
  );
  throws(
    () => verifyCheckpoint(checkpoint, hash('wrong-pin')),
    /pinned hash/,
    'wrong operator pin rejected',
  );
  throws(
    () => verifyCheckpoint({
      ...checkpoint,
      l1Origin: {
        ...checkpoint.l1Origin,
        previousDepositSource: {
          blockNumber: checkpoint.l1Origin.scanStartL1Block,
          transactionIndex: '0',
          logIndex: '0',
          blockHash: hash('cursor-block'),
          transactionHash: hash('cursor-transaction'),
        },
      },
    }),
    /must precede/,
    'checkpoint rejects a deposit cursor inside the post-fork scan range',
  );
  throws(
    () => verifyCheckpoint({
      ...checkpoint,
      l1Origin: {
        ...checkpoint.l1Origin,
        userTransactionPolicy: 'suppress-during-backlog' as never,
      },
    }),
    /selection policy is unsupported/,
    'checkpoint rejects total txpool suppression policy',
  );

  const artifactKey = ethers.Wallet.createRandom().privateKey;
  process.env.BATCH_ARTIFACT_SIGNER_PRIVATE_KEY = artifactKey;
  const root = mkdtempSync(join(tmpdir(), 'teqoin-artifact-v2-'));
  try {
    const raw = Buffer.from('TQF3 canonical codec fixture');
    const compressed = Buffer.from('zstd fixture bytes');
    const store = new BatchArtifactStore(root, true);
    const manifest = await store.publish({
      epochId: 'testnet-v5-fixture',
      batchNumber: 1n,
      l2StartBlock: 1000n,
      l2EndBlock: 1099n,
      l1TxHash: hash('l1-tx'),
      chainId: 11155111,
      diamondAddress: address(1),
      wireHash: ethers.keccak256(raw),
      wireSize: raw.length,
      codecVersion: 3,
      headerVersion: 5,
      headerHash: hash('header'),
      outputRoot: hash('output'),
      submitCalldata: '0x775c17fe',
      compressionVersion: 1,
      rawData: raw,
      compressionAlgorithm: 'zstd',
      compressedData: compressed,
      compressedSize: compressed.length,
      compressionRatio: compressed.length / raw.length,
      l1DataAvailability: {
        mode: 'blob',
        daCommitment: hash('blob-set'),
        daDataHash: ethers.keccak256(compressed),
        daByteSize: compressed.length,
        blobVersionedHashes: [`0x01${'11'.repeat(31)}`],
      },
    });
    ok(manifest.schema === 'teqoin.batchArtifact.v2', 'Codec V3 writes artifact schema V2');
    ok(manifest.codecVersion === 3, 'manifest freezes Codec V3');
    ok(manifest.header?.version === 5, 'manifest freezes Header V5');
    ok(manifest.l1DataAvailability.payloadEncoding === 'zstd-codec', 'Blob DA binds compressed Codec V3');
    ok(manifest.l1DataAvailability.daDataHash === ethers.keccak256(compressed), 'DA hash binds compressed bytes');
    const verified = await store.verify(1n, 'testnet-v5-fixture');
    ok(verified.ok, `fresh signed manifest verifies: ${verified.errors.join('; ')}`);
    const persisted = JSON.parse(readFileSync(store.manifestPath(1n, 'testnet-v5-fixture'), 'utf8'));
    ok(persisted.manifestHash === manifest.manifestHash, 'atomic manifest persisted exact signed hash');
    writeFileSync(join(store.batchDir(1n, 'testnet-v5-fixture'), 'batch.zstd.bin'), Buffer.from('tampered'));
    const tampered = await store.verify(1n, 'testnet-v5-fixture');
    ok(!tampered.ok && tampered.errors.some((error) => error.includes('compressed')), 'compressed artifact tampering detected');
  } finally {
    rmSync(root, { recursive: true, force: true });
    delete process.env.BATCH_ARTIFACT_SIGNER_PRIVATE_KEY;
  }

  console.log(JSON.stringify({ ok: true, assertions }, null, 2));
}

function testCandidateTupleDecoder(): void {
  const tuple: any = {
    length: 33,
    headerHash: hash('tuple-header'),
    postStateRoot: hash('tuple-state'),
  };
  ok(unwrapCandidateBatchRecordResult(tuple) === tuple, 'ethers v6 direct tuple result accepted');
  ok(unwrapCandidateBatchRecordResult([tuple]) === tuple, 'nested low-level tuple result accepted');
  throws(
    () => unwrapCandidateBatchRecordResult([hash('not-a-tuple')]),
    /unsupported ABI result shape/,
    'shifted string result is rejected instead of silently decoded',
  );
}

function testLifecycleMatrix(): void {
  const states = allBlobLifecycleStates();
  const expected: Record<typeof states[number], readonly typeof states[number][]> = {
    CREATED: ['CREATED', 'SIGNED', 'FAILED_RETRYABLE', 'FAILED_FATAL'],
    SIGNED: ['SIGNED', 'SENT', 'FAILED_RETRYABLE', 'FAILED_FATAL'],
    SENT: ['SENT', 'MINED', 'FAILED_RETRYABLE', 'FAILED_FATAL'],
    MINED: ['MINED', 'CONFIRMED', 'FAILED_RETRYABLE', 'FAILED_FATAL'],
    CONFIRMED: ['CONFIRMED', 'VERIFIED', 'FAILED_RETRYABLE', 'FAILED_FATAL'],
    VERIFIED: ['VERIFIED'],
    FAILED_RETRYABLE: ['FAILED_RETRYABLE', 'CREATED', 'FAILED_FATAL'],
    FAILED_FATAL: ['FAILED_FATAL'],
  };

  for (const current of states) {
    for (const next of states) {
      const allowed = expected[current].includes(next);
      ok(
        canBlobLifecycleTransition(current, next) === allowed,
        `lifecycle matrix ${current} -> ${next}`,
      );
      if (allowed) {
        assertBlobLifecycleTransition(current, next);
      } else {
        throws(
          () => assertBlobLifecycleTransition(current, next),
          /Invalid blob lifecycle transition/,
          `lifecycle must reject ${current} -> ${next}`,
        );
      }
    }
  }

  for (const next of states) {
    ok(
      canBlobLifecycleTransition(null, next) === (next === 'CREATED'),
      `new lifecycle boundary -> ${next}`,
    );
  }
}

function testServiceActivationMatrix(): void {
  const plan = (origin: 'legacy-eoa' | 'shadow' | 'engine', settlement: 'legacy' | 'candidate-v5-shadow' | 'candidate-v5-blob') =>
    buildSequencerServicePlan({
      l1Origin: { mode: origin } as any,
      settlement: { mode: settlement } as any,
    });

  const legacy = plan('legacy-eoa', 'legacy');
  ok(!legacy.deterministicL1Origin, 'legacy mode has no deterministic origin producer');
  ok(legacy.legacyDepositListener && legacy.legacyDepositProcessor, 'legacy deposit services stay paired');
  ok(legacy.legacyBatchSubmitter && !legacy.candidateBatchSubmitter, 'legacy batch path is exclusive');
  ok(legacy.legacyWithdrawalListener && legacy.legacyWithdrawalFinalizer, 'legacy withdrawal ABI stays paired');

  const shadow = plan('shadow', 'candidate-v5-shadow');
  ok(shadow.deterministicL1Origin, 'shadow derives deterministic L1 origin data');
  ok(shadow.legacyDepositListener && shadow.legacyDepositProcessor, 'shadow keeps legacy deposits authoritative');
  ok(shadow.legacyBatchSubmitter && shadow.candidateBatchSubmitter, 'shadow compares both batch builders');
  ok(shadow.legacyWithdrawalListener && shadow.legacyWithdrawalFinalizer, 'shadow preserves legacy withdrawals');

  const candidate = plan('engine', 'candidate-v5-blob');
  ok(candidate.deterministicL1Origin, 'candidate mode enables deterministic origins');
  ok(!candidate.legacyDepositListener && !candidate.legacyDepositProcessor, 'candidate mode disables EOA deposits');
  ok(!candidate.legacyBatchSubmitter && candidate.candidateBatchSubmitter, 'candidate Blob path is exclusive');
  ok(!candidate.legacyWithdrawalListener && !candidate.legacyWithdrawalFinalizer, 'candidate mode rejects legacy withdrawal ABI');

  throws(
    () => plan('shadow', 'candidate-v5-blob'),
    /requires deterministic Engine/,
    'candidate Blob settlement cannot run with shadow origins',
  );
  throws(
    () => plan('legacy-eoa', 'candidate-v5-blob'),
    /requires deterministic Engine/,
    'candidate Blob settlement cannot run with EOA deposits',
  );
}

function hash(label: string): string {
  return ethers.keccak256(ethers.toUtf8Bytes(label)).toLowerCase();
}

function address(value: number): string {
  return ethers.getAddress(`0x${value.toString(16).padStart(40, '0')}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
