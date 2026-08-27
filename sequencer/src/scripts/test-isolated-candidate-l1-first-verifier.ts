import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { readFileSync, writeFileSync } from 'fs';
import { ethers } from 'ethers';
import {
  CANDIDATE_SEQUENCER_ABI,
  unwrapCandidateBatchRecordResult,
} from '../services/candidate-settlement-abi';
import { runCandidateV5L1Verifier } from '../services/candidate-v5-l1-verifier.service';
import { buildL1V5Evidence, L1V5EvidenceContext } from '../services/l1-v5-evidence-builder';

const GENESIS_PARENT_HASH = ethers.id('TEQOIN_BATCH_GENESIS_V5').toLowerCase();

interface TestBeaconSidecar {
  index: string;
  blob: string;
  kzg_commitment: string;
  kzg_proof: string;
}

interface IsolatedArtifact {
  l1TransactionHash: string;
  l1BlockNumber: number;
  header: {
    headerHash: string;
    outputRoot: string;
    header: Record<string, string>;
  };
  codec: { hash: string; size: number };
  compression: { hash: string; size: number };
  blobVersionedHashes: string[];
  testBeaconSidecars: TestBeaconSidecar[];
}

let assertions = 0;

function ok(condition: unknown, message: string): asserts condition {
  assertions += 1;
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

async function main(): Promise<void> {
  const provider = new ethers.JsonRpcProvider(required('ISOLATED_L1_RPC_URL'));
  const artifact = JSON.parse(
    readFileSync(required('ISOLATED_CANDIDATE_ARTIFACT_OUTPUT'), 'utf8'),
  ) as IsolatedArtifact;
  const settlement = ethers.getAddress(required('CANDIDATE_L1_DIAMOND'));
  const l2Bridge = ethers.getAddress(required('CANDIDATE_L2_BRIDGE'));
  let beacon: Server | null = null;

  try {
    ok(artifact.testBeaconSidecars.length > 0, 'test Beacon sidecars are present');
    ok(
      artifact.testBeaconSidecars.length === artifact.blobVersionedHashes.length,
      'test Beacon sidecar count matches the type-3 transaction',
    );
    const [network, transaction, receipt, genesis, batchBlock] = await Promise.all([
      provider.getNetwork(),
      provider.getTransaction(artifact.l1TransactionHash),
      provider.getTransactionReceipt(artifact.l1TransactionHash),
      provider.getBlock(0),
      provider.getBlock(artifact.l1BlockNumber),
    ]);
    if (!transaction || !receipt || !genesis?.hash || !batchBlock?.hash) {
      throw new Error('Missing isolated L1 transaction, receipt, genesis, or batch block');
    }
    ok(transaction.type === 3, 'independent path starts from an L1 type-3 transaction');
    ok(receipt.status === 1, 'independent path requires a successful L1 receipt');
    ok(batchBlock.hash.toLowerCase() === receipt.blockHash.toLowerCase(), 'Beacon anchor block contains the batch transaction');

    const genesisTime = BigInt(batchBlock.timestamp) - 120n;
    if (genesisTime <= 0n) throw new Error('Invalid isolated Beacon genesis time');
    const slot = (BigInt(batchBlock.timestamp) - genesisTime) / 12n;
    beacon = await startBeaconBoundary({
      genesisTime,
      slot,
      blockNumber: BigInt(batchBlock.number),
      blockHash: batchBlock.hash,
      sidecars: artifact.testBeaconSidecars,
    });
    const address = beacon.address() as AddressInfo;
    const beaconUrl = `http://127.0.0.1:${address.port}`;

    const context: L1V5EvidenceContext = {
      l1ChainId: network.chainId,
      l2ChainId: BigInt(artifact.header.header.l2ChainId),
      settlementContract: settlement,
      l2Bridge,
      previousBatchHash: GENESIS_PARENT_HASH,
      previousDepositSource: null,
      eventScanStart: 1n,
      originMaxTransactionsPerBlock: 100,
      originMaxGasPerBlock: 30_000_000n,
    };
    const diagnosticEvidence = await buildL1V5Evidence({
      provider,
      beaconUrl,
      batchTransactionHash: artifact.l1TransactionHash,
      context,
      maximumBlocks: 64,
    });
    const diagnosticPath = process.env.ISOLATED_L1_EVIDENCE_OUTPUT?.trim();
    if (diagnosticPath) {
      writeFileSync(diagnosticPath, `${JSON.stringify(diagnosticEvidence)}\n`, { mode: 0o600 });
    }

    const result = await runCandidateV5L1Verifier({
      provider,
      beaconUrls: [beaconUrl],
      batchTransactionHash: artifact.l1TransactionHash,
      expectedFirstParent: genesis.hash,
      verifierBinary: process.env.TEQOIN_L1_V5_VERIFIER_BIN,
      maximumBlocks: 64,
      timeoutMs: 120_000,
      context,
    });

    ok(result.ok, 'Rust L1-first verifier succeeded');
    ok(result.batchTransactionHash.toLowerCase() === artifact.l1TransactionHash.toLowerCase(), 'verified exact batch transaction');
    ok(result.headerHash.toLowerCase() === artifact.header.headerHash.toLowerCase(), 'verified Header V5 hash');
    ok(result.outputRoot.toLowerCase() === artifact.header.outputRoot.toLowerCase(), 'verified output root');
    ok(result.batchNumber === '1', 'verified first post-fork batch number');
    ok(result.codecVersion === '3', 'verified Codec V3');
    ok(result.compressionVersion === '1', 'verified zstd V1');
    ok(result.compressedDataHash.toLowerCase() === artifact.compression.hash.toLowerCase(), 'reconstructed compressed payload hash');
    ok(result.compressedByteSize === String(artifact.compression.size), 'reconstructed compressed payload size');
    ok(result.uncompressedDataHash.toLowerCase() === artifact.codec.hash.toLowerCase(), 'decoded Codec V3 payload hash');
    ok(result.uncompressedByteSize === String(artifact.codec.size), 'decoded Codec V3 payload size');
    ok(Number(result.blobCount) === artifact.blobVersionedHashes.length, 'verified minimal blob count');
    ok(Object.values(result.checks).every(Boolean), 'all independent authentication checks passed');

    const contract = new ethers.Contract(settlement, CANDIDATE_SEQUENCER_ABI, provider);
    const record = unwrapCandidateBatchRecordResult(await contract.batchRecord(1n));
    ok(String(record.headerHash ?? record[0]).toLowerCase() === result.headerHash.toLowerCase(), 'L1 record matches independently decoded header');
    ok(String(record.postStateRoot ?? record[1]).toLowerCase() === result.postStateRoot.toLowerCase(), 'L1 record matches independently decoded post-state root');
    ok(String(record.transactionsRoot ?? record[2]).toLowerCase() === result.transactionsRoot.toLowerCase(), 'L1 record matches independently decoded transactions root');
    ok(String(record.withdrawalsRoot ?? record[3]).toLowerCase() === result.withdrawalsRoot.toLowerCase(), 'L1 record matches independently decoded withdrawals root');
    ok(BigInt(record.daMode ?? record[25]) === 2n, 'L1 record requires Blob DA');

    console.log(JSON.stringify({
      ok: true,
      assertions,
      source: 'L1 execution RPC + isolated Beacon API boundary',
      verifier: 'Rust teqoin-l1-v5-verifier',
      batchTransactionHash: result.batchTransactionHash,
      headerHash: result.headerHash,
      evidenceHash: result.evidenceHash,
      authenticatedChecks: Object.keys(result.checks).filter((key) => result.checks[key]),
    }, null, 2));
  } finally {
    if (beacon) await closeServer(beacon);
    await provider.destroy();
  }
}

async function startBeaconBoundary(input: {
  genesisTime: bigint;
  slot: bigint;
  blockNumber: bigint;
  blockHash: string;
  sidecars: TestBeaconSidecar[];
}): Promise<Server> {
  const server = createServer((request, response) => {
    const path = request.url?.split('?')[0] || '';
    let body: unknown;
    if (path === '/eth/v1/beacon/genesis') {
      body = { data: { genesis_time: input.genesisTime.toString() } };
    } else if (path === '/eth/v2/beacon/blocks/finalized') {
      body = {
        data: {
          message: {
            body: {
              execution_payload: {
                block_number: input.blockNumber.toString(),
                block_hash: input.blockHash,
              },
            },
          },
        },
      };
    } else if (path === `/eth/v1/beacon/blob_sidecars/${input.slot}`) {
      body = { data: input.sidecars };
    } else {
      response.statusCode = 404;
      body = { code: 404, message: 'not found' };
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolvePromise());
  });
  return server;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    server.close((error) => error ? reject(error) : resolvePromise());
  });
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : error);
  process.exit(1);
});
