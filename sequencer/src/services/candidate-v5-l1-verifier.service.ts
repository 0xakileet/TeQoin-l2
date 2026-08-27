import { spawn } from 'child_process';
import { chmod, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { ethers } from 'ethers';
import {
  buildL1V5Evidence,
  getBeaconFinalizedExecution,
  L1V5EvidenceContext,
} from './l1-v5-evidence-builder';

const MAX_VERIFIER_OUTPUT_BYTES = 4 * 1024 * 1024;

export interface CandidateV5L1VerificationResult {
  schema: 'teqoin.l1BlobVerification.v1';
  ok: true;
  evidenceHash: string;
  l1ChainId: string;
  l2ChainId: string;
  settlementContract: string;
  l2Bridge: string;
  previousBatchHash: string;
  eventScanStart: string;
  expectedFirstParent: string;
  l1RangeStart: string;
  l1RangeEnd: string;
  finalizedAnchor: string;
  batchTransactionHash: string;
  headerHash: string;
  outputRoot: string;
  batchNumber: string;
  l2StartBlock: string;
  l2EndBlock: string;
  l1OriginNumber: string;
  l1OriginHash: string;
  preStateRoot: string;
  postStateRoot: string;
  transactionsRoot: string;
  transactionCount: string;
  withdrawalsRoot: string;
  withdrawalCount: string;
  forcedTransactionsRoot: string;
  forcedTransactionCount: string;
  compressedDataHash: string;
  compressedByteSize: string;
  uncompressedDataHash: string;
  uncompressedByteSize: string;
  blobCount: string;
  codecVersion: string;
  compressionVersion: string;
  lastIncludedDepositSource: Record<string, string> | null;
  checks: Record<string, boolean>;
}

export interface RunCandidateV5L1VerifierInput {
  provider: ethers.JsonRpcProvider;
  beaconUrls: string[];
  batchTransactionHash: string;
  context: L1V5EvidenceContext;
  expectedFirstParent: string;
  verifierBinary?: string;
  maximumBlocks?: number;
  timeoutMs?: number;
}

/**
 * Builds evidence from execution RPC + a quorum of Beacon endpoints, then
 * invokes the memory-safe Rust verifier. No sequencer artifact is read.
 */
export async function runCandidateV5L1Verifier(
  input: RunCandidateV5L1VerifierInput,
): Promise<CandidateV5L1VerificationResult> {
  const expectedParent = requireHash(input.expectedFirstParent, 'expectedFirstParent');
  const beaconUrls = [...new Set(input.beaconUrls.map(trimUrl))];
  if (beaconUrls.length === 0) throw new Error('At least one Beacon endpoint is required');
  const anchors = await Promise.all(beaconUrls.map(getBeaconFinalizedExecution));
  const trusted = anchors[0];
  for (const anchor of anchors.slice(1)) {
    if (anchor.blockNumber !== trusted.blockNumber || anchor.blockHash !== trusted.blockHash) {
      throw new Error('Beacon finalized execution anchors disagree');
    }
  }

  const evidence = await buildL1V5Evidence({
    provider: input.provider,
    beaconUrl: beaconUrls[0],
    batchTransactionHash: input.batchTransactionHash,
    context: input.context,
    maximumBlocks: input.maximumBlocks,
  });
  if (evidence.expectedFirstParent !== expectedParent) {
    throw new Error('Execution evidence does not link to the trusted previous L1 anchor');
  }
  if (evidence.finalizedAnchor !== trusted.blockHash) {
    throw new Error('Execution evidence does not terminate at the Beacon quorum anchor');
  }

  const directory = await mkdtemp(join(tmpdir(), 'teqoin-l1-v5-evidence-'));
  const evidencePath = join(directory, 'evidence.json');
  try {
    await chmod(directory, 0o700);
    await writeFile(evidencePath, JSON.stringify(evidence), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    const result = await invokeVerifier({
      binary: resolve(input.verifierBinary || 'tools/l1-v5-verifier/target/release/teqoin-l1-v5-verifier'),
      evidencePath,
      expectedFirstParent: expectedParent,
      finalizedAnchor: trusted.blockHash,
      timeoutMs: input.timeoutMs ?? 15 * 60_000,
    });
    validateVerificationResult(result, input);
    return result;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function invokeVerifier(input: {
  binary: string;
  evidencePath: string;
  expectedFirstParent: string;
  finalizedAnchor: string;
  timeoutMs: number;
}): Promise<CandidateV5L1VerificationResult> {
  if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1_000 || input.timeoutMs > 60 * 60_000) {
    throw new Error('Invalid L1 V5 verifier timeout');
  }
  return new Promise((resolvePromise, reject) => {
    const child = spawn(input.binary, [
      input.evidencePath,
      '--expected-first-parent',
      input.expectedFirstParent,
      '--finalized-anchor',
      input.finalizedAnchor,
    ], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH || '/usr/bin:/bin' },
    });
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error(`L1 V5 verifier exceeded ${input.timeoutMs}ms`));
    }, input.timeoutMs);
    const append = (current: string, currentBytes: number, chunk: Buffer): [string, number] => {
      const nextBytes = currentBytes + chunk.length;
      if (nextBytes > MAX_VERIFIER_OUTPUT_BYTES) {
        child.kill('SIGKILL');
        finish(new Error('L1 V5 verifier output exceeded safety bound'));
      }
      return [`${current}${chunk.toString('utf8')}`, nextBytes];
    };
    child.stdout.on('data', (chunk: Buffer) => {
      [stdout, stdoutBytes] = append(stdout, stdoutBytes, chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      [stderr, stderrBytes] = append(stderr, stderrBytes, chunk);
    });
    child.on('error', finish);
    child.on('close', (code, signal) => {
      if (settled) return;
      if (code !== 0) {
        finish(new Error(
          `L1 V5 verifier failed code=${code} signal=${signal || 'none'}: ${stderr.trim()}`,
        ));
        return;
      }
      try {
        finish(undefined, JSON.parse(stdout) as CandidateV5L1VerificationResult);
      } catch (error) {
        finish(new Error(`L1 V5 verifier returned invalid JSON: ${errorMessage(error)}`));
      }
    });

    function finish(error?: Error | null, result?: CandidateV5L1VerificationResult): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolvePromise(result!);
    }
  });
}

function validateVerificationResult(
  result: CandidateV5L1VerificationResult,
  input: RunCandidateV5L1VerifierInput,
): void {
  if (result?.schema !== 'teqoin.l1BlobVerification.v1' || result.ok !== true) {
    throw new Error('Rust verifier did not return a successful V1 result');
  }
  if (
    BigInt(result.l1ChainId) !== input.context.l1ChainId
    || BigInt(result.l2ChainId) !== input.context.l2ChainId
    || ethers.getAddress(result.settlementContract) !== ethers.getAddress(input.context.settlementContract)
    || ethers.getAddress(result.l2Bridge) !== ethers.getAddress(input.context.l2Bridge)
    || requireHash(result.previousBatchHash, 'result.previousBatchHash')
      !== requireHash(input.context.previousBatchHash, 'context.previousBatchHash')
    || BigInt(result.eventScanStart) !== input.context.eventScanStart
    || requireHash(result.expectedFirstParent, 'result.expectedFirstParent')
      !== requireHash(input.expectedFirstParent, 'expectedFirstParent')
    || requireHash(result.batchTransactionHash, 'result.batchTransactionHash')
      !== requireHash(input.batchTransactionHash, 'batchTransactionHash')
  ) throw new Error('Rust verifier result context differs from requested context');
  if (result.codecVersion !== '3' || result.compressionVersion !== '1' || BigInt(result.blobCount) < 1n) {
    throw new Error('Rust verifier result is not Header V5 / Codec V3 / zstd / Blob');
  }
  const requiredChecks = [
    'executionHeadersAuthenticated',
    'finalizedHeaderChainAuthenticated',
    'completeTransactionAndReceiptBodiesAuthenticated',
    'batchTransactionInL1Trie',
    'blobKzgProofsVerified',
    'headerV5Decoded',
    'codecV3Decoded',
    'zstdPayloadHashAndSizeVerified',
    'l1OriginEventsComplete',
    'artifactRootsMatchHeader',
  ];
  if (requiredChecks.some((check) => result.checks?.[check] !== true)) {
    throw new Error('Rust verifier did not complete every required authentication check');
  }
}

function requireHash(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ethers.isHexString(value, 32)) throw new Error(`${field} must be bytes32`);
  return value.toLowerCase();
}

function trimUrl(value: string): string {
  const trimmed = value.trim().replace(/\/$/, '');
  if (!/^https?:\/\//.test(trimmed)) throw new Error('Beacon URL must be HTTP(S)');
  return trimmed;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
