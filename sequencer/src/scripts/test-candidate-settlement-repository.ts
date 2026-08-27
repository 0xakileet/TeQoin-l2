import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { closeDatabase, initDatabase, query } from '../database/connection';
import {
  CandidateBatchFitCheckRecord,
  CandidateSettlementRepository,
} from '../database/candidate-settlement.repository';

let assertions = 0;

async function main(): Promise<void> {
  const databaseUrl = requiredTestDatabaseUrl();
  await initDatabase(databaseUrl);
  const repository = new CandidateSettlementRepository();
  const epochId = `ci-${process.pid}-${Date.now()}`;

  try {
    const firstFit = fit(epochId, 1n, 100n, 100n);
    await repository.savePrecanonicalFitCheck(firstFit);
    equal((await repository.getFitCheck(epochId, 1n, 100n))?.canonicalized, false);

    const canonical = await repository.markFitCheckCanonical({
      epochId,
      batchNumber: 1n,
      l2EndBlock: 100n,
      blockHash: firstFit.blockHash,
    });
    equal(canonical.canonicalized, true);

    await rejects(
      repository.savePrecanonicalFitCheck({ ...firstFit, codecHash: hash('changed-codec') }),
      /cannot change/,
    );
    await rejects(
      repository.markFitCheckCanonical({
        epochId,
        batchNumber: 1n,
        l2EndBlock: 100n,
        blockHash: hash('wrong-block'),
      }),
      /block hash mismatch/,
    );

    const seal = await repository.sealBatch({
      epochId,
      batchNumber: 1n,
      l2StartBlock: 100n,
      l2EndBlock: 100n,
      configVersion: firstFit.configVersion,
      configHash: firstFit.configHash,
      reason: 'MAX_BLOCKS',
    });
    equal(seal.expectedHeaderHash, firstFit.headerHash);
    equal((await repository.getUnreleasedSealAtHead(epochId, 100n))?.batchNumber, 1n);
    // A stale seal must block even if an operational bug moved the local head.
    equal((await repository.getUnreleasedSealAtHead(epochId, 101n))?.batchNumber, 1n);
    await rejects(
      repository.sealBatch({
        epochId,
        batchNumber: 1n,
        l2StartBlock: 100n,
        l2EndBlock: 100n,
        configVersion: firstFit.configVersion,
        configHash: firstFit.configHash,
        reason: 'CAPACITY_TRANSACTION_COUNT',
      }),
      /sealed differently/,
    );

    await repository.saveBuiltArtifact(artifact(epochId, 1n, 100n, firstFit));
    const txHash = hash('confirmed-transaction');
    await repository.markSubmitted({
      epochId,
      batchNumber: 1n,
      txHash,
      l1BlockNumber: 500n,
    });
    const released = await repository.getSeal(epochId, 1n);
    equal(released?.releaseL1TxHash, txHash);
    ok(released?.releasedAt instanceof Date, 'confirmed submission released its exact seal');
    equal(await repository.getUnreleasedSealAtHead(epochId, 100n), null);

    await rejects(
      repository.markSubmitted({
        epochId,
        batchNumber: 1n,
        txHash: hash('different-confirmation'),
        l1BlockNumber: 501n,
      }),
      /matching deterministic batch seal/,
    );
    const confirmed = await repository.getSubmission(epochId, 1n);
    equal(confirmed.l1_tx_hash, txHash);
    equal(confirmed.l1_block_number, '500');

    const secondFit = fit(epochId, 2n, 101n, 101n);
    await repository.savePrecanonicalFitCheck(secondFit);
    await repository.markFitCheckCanonical({
      epochId,
      batchNumber: 2n,
      l2EndBlock: 101n,
      blockHash: secondFit.blockHash,
    });
    await repository.saveBuiltArtifact(artifact(epochId, 2n, 101n, secondFit));
    await rejects(
      repository.markSubmitted({
        epochId,
        batchNumber: 2n,
        txHash: hash('unsealed-confirmation'),
        l1BlockNumber: 502n,
      }),
      /matching deterministic batch seal/,
    );
    equal((await repository.getSubmission(epochId, 2n)).status, 'BUILT');

    await repository.transitionLifecycle({
      epochId,
      batchNumber: 1n,
      nextState: 'CREATED',
      attempts: 1,
      blobVersionedHashes: [hash('blob')],
      daCommitment: hash('da-commitment'),
      daDataHash: firstFit.compressedHash,
      daByteSize: firstFit.compressedSize,
      headerHash: firstFit.headerHash,
    });
    await rejects(
      repository.transitionLifecycle({
        epochId,
        batchNumber: 1n,
        nextState: 'MINED',
        attempts: 1,
      }),
      /Invalid blob lifecycle transition/,
    );

    const signerAddress = ethers.getAddress('0x0000000000000000000000000000000000000001');
    await repository.transitionLifecycle({
      epochId,
      batchNumber: 1n,
      nextState: 'SIGNED',
      signerAddress,
      nonce: 7n,
      rawSignedTransaction: '0x01',
      transactionRequest: { type: 3 },
      attempts: 1,
    });
    await repository.transitionLifecycle({
      epochId,
      batchNumber: 1n,
      nextState: 'SENT',
      txHash,
      attempts: 1,
    });
    await repository.transitionLifecycle({
      epochId,
      batchNumber: 1n,
      nextState: 'FAILED_RETRYABLE',
      failureCode: 'DROPPED',
      failureReason: 'simulated dropped transaction',
      attempts: 1,
    });
    const failed = await repository.getLifecycle(epochId, 1n);
    equal(failed?.state, 'FAILED_RETRYABLE');
    equal(failed?.failureCode, 'DROPPED');

    await repository.transitionLifecycle({
      epochId,
      batchNumber: 1n,
      nextState: 'CREATED',
      attempts: 2,
    });
    const retried = await repository.getLifecycle(epochId, 1n);
    equal(retried?.state, 'CREATED');
    equal(retried?.failureCode, null);
    equal(retried?.attempts, 2);

    await repository.transitionLifecycle({
      epochId,
      batchNumber: 1n,
      nextState: 'SIGNED',
      signerAddress,
      nonce: 7n,
      rawSignedTransaction: '0x02',
      attempts: 2,
    });
    await repository.transitionLifecycle({
      epochId,
      batchNumber: 1n,
      nextState: 'SENT',
      txHash,
      attempts: 2,
    });
    await repository.transitionLifecycle({
      epochId,
      batchNumber: 1n,
      nextState: 'MINED',
      l1BlockNumber: 500n,
      l1BlockHash: hash('l1-block'),
      confirmations: 0,
      attempts: 2,
    });
    await repository.transitionLifecycle({
      epochId,
      batchNumber: 1n,
      nextState: 'CONFIRMED',
      confirmations: 12,
      attempts: 2,
    });
    const manifestHash = hash('manifest');
    const verified = await repository.markVerified({
      epochId,
      batchNumber: 1n,
      manifestHash,
      verification: { evidenceHash: hash('evidence'), source: 'l1-first' },
    });
    equal(verified.state, 'VERIFIED');
    ok(verified.verifiedAt instanceof Date, 'verification timestamp persisted');
    equal((await repository.getSubmission(epochId, 1n)).status, 'VERIFIED');

    console.log(`Candidate settlement repository tests passed (${assertions} assertions)`);
  } finally {
    await closeDatabase();
  }
}

function fit(
  epochId: string,
  batchNumber: bigint,
  l2StartBlock: bigint,
  l2EndBlock: bigint,
): CandidateBatchFitCheckRecord {
  return {
    epochId,
    batchNumber,
    l2StartBlock,
    l2EndBlock,
    blockHash: hash(`block-${l2EndBlock}`),
    configVersion: 4n,
    configHash: hash('config'),
    headerHash: hash(`header-${batchNumber}`),
    codecHash: ethers.keccak256(Buffer.from(`codec-${batchNumber}`)).toLowerCase(),
    compressedHash: ethers.keccak256(Buffer.from(`zstd-${batchNumber}`)).toLowerCase(),
    codecSize: Buffer.byteLength(`codec-${batchNumber}`),
    compressedSize: Buffer.byteLength(`zstd-${batchNumber}`),
    blobCount: 1,
    canonicalized: false,
    canonicalizedAt: null,
  };
}

function artifact(
  epochId: string,
  batchNumber: bigint,
  blockNumber: bigint,
  fitCheck: CandidateBatchFitCheckRecord,
) {
  const codecData = Buffer.from(`codec-${batchNumber}`);
  const compressedData = Buffer.from(`zstd-${batchNumber}`);
  return {
    epochId,
    batchNumber,
    l2StartBlock: blockNumber,
    l2EndBlock: blockNumber,
    headerHash: fitCheck.headerHash,
    headerJson: JSON.stringify({ version: 5, batchNumber: batchNumber.toString() }),
    outputRoot: hash(`output-${batchNumber}`),
    submitCalldata: '0x1234',
    codecHash: ethers.keccak256(codecData).toLowerCase(),
    codecData,
    codecCanonicalJson: JSON.stringify({ version: 3 }),
    compressedHash: ethers.keccak256(compressedData).toLowerCase(),
    compressedData,
    compressionAlgorithm: 'zstd' as const,
    blobVersionedHashes: [hash(`blob-${batchNumber}`)],
  };
}

function requiredTestDatabaseUrl(): string {
  const value = process.env.CANDIDATE_REPOSITORY_TEST_DATABASE_URL?.trim();
  if (!value) throw new Error('CANDIDATE_REPOSITORY_TEST_DATABASE_URL is required');
  const parsed = new URL(value);
  const database = parsed.pathname.slice(1);
  if (!['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname)) {
    throw new Error('Candidate repository tests require a local disposable PostgreSQL database');
  }
  if (!/(?:^|_)(?:ci|test)(?:_|$)/i.test(database)) {
    throw new Error('Candidate repository test database name must contain a ci/test marker');
  }
  return value;
}

function hash(value: string): string {
  return ethers.keccak256(ethers.toUtf8Bytes(value)).toLowerCase();
}

function ok(value: unknown, message: string): asserts value {
  assertions += 1;
  assert.ok(value, message);
}

function equal<T>(actual: T, expected: T): void {
  assertions += 1;
  assert.equal(actual, expected);
}

async function rejects(promise: Promise<unknown>, expected: RegExp): Promise<void> {
  assertions += 1;
  await assert.rejects(promise, expected);
}

main().catch(async (error) => {
  console.error(error instanceof Error ? error.stack || error.message : error);
  await closeDatabase().catch(() => undefined);
  process.exit(1);
});
