import { readFileSync } from 'fs';
import { ethers } from 'ethers';
import jwt from 'jsonwebtoken';

const L1_ORIGIN_TYPE = '7e';
const SYSTEM_DEPOSITOR = '0xdeaddeaddeaddeaddeaddeaddeaddeaddead0001';
const REPLAY_REGISTRY = '0x42000000000000000000000000000000000000fe';
const REPLAY_DOMAIN = '0x869062ecb9c3610b8946d4a7c578631c09b8d93f893775f8f3f82167fbd39dc7';
const USER_SIGNER = new ethers.Wallet(
  ethers.keccak256(ethers.toUtf8Bytes('teqoin-isolated-origin-user-v1')),
);
const RECIPIENT = USER_SIGNER.address;
const USER_DESTINATION = '0x000000000000000000000000000000000000bEEF';
const FORCED_SENDER = '0x000000000000000000000000000000000000f0CE';
const FEE_RECIPIENT = '0x000000000000000000000000000000000000FEE1';
const DEPOSIT_SOURCE = ethers.keccak256(ethers.toUtf8Bytes('isolated-deposit-source-v1'));
const FORCED_SOURCE = ethers.keccak256(ethers.toUtf8Bytes('isolated-forced-source-v1'));
const DEPOSIT_VALUE = 10_000_000_000_000_000n;
const L1_ORIGIN_NUMBER = 10n;
const L1_ORIGIN_HASH = ethers.keccak256(ethers.toUtf8Bytes('isolated-l1-origin-hash-v1'));
const L1_ORIGIN_TIMESTAMP = 2n;
const L1_ORIGIN_PREV_RANDAO = ethers.keccak256(ethers.toUtf8Bytes('isolated-l1-prev-randao-v1'));
const L1_ORIGIN_BEACON_ROOT = ethers.keccak256(ethers.toUtf8Bytes('isolated-l1-beacon-root-v1'));
const CONFIG_HASH = ethers.keccak256(ethers.toUtf8Bytes('isolated-system-config-v4-v1'));

interface RpcBlock {
  number: string;
  hash: string;
  timestamp: string;
  transactions: string[];
}

interface ExecutionPayload {
  blockNumber: string;
  blockHash: string;
  timestamp: string;
  transactions: string[];
  withdrawals: unknown[];
  [key: string]: unknown;
}

let assertions = 0;
let requestId = 0;

function ok(condition: unknown, message: string): asserts condition {
  assertions += 1;
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

async function main(): Promise<void> {
  const publicRpc = required('ISOLATED_L2_RPC_URL');
  const engineRpc = required('ISOLATED_ENGINE_RPC_URL');
  const jwtSecret = readFileSync(required('ISOLATED_JWT_SECRET_PATH'), 'utf8').trim();
  const mode = parseMode(process.argv.slice(2));

  const chainId = await rpc<string>(publicRpc, 'eth_chainId', []);
  ok(BigInt(chainId) === 420_377n, 'isolated chain ID');
  if (mode === 'prepare-prefork') {
    await preparePrefork(publicRpc, engineRpc, jwtSecret);
    printResult('prefork-snapshot-ready');
    return;
  }
  if (mode === 'verify-restart') {
    await verifyPersistedState(publicRpc, engineRpc, jwtSecret);
    printResult('restart-verified');
    return;
  }
  if (mode === 'verify-rollback') {
    await verifyRolledBackState(publicRpc);
    printResult('rollback-verified');
    return;
  }

  await executePostfork(publicRpc, engineRpc, jwtSecret);
  printResult('origin-engine-verified');
}

async function preparePrefork(
  publicRpc: string,
  engineRpc: string,
  jwtSecret: string,
): Promise<void> {
  const genesis = await rpc<RpcBlock>(publicRpc, 'eth_getBlockByNumber', ['0x0', false]);
  ok(BigInt(genesis.number) === 0n, 'genesis available');
  const genesisTimestamp = BigInt(genesis.timestamp);
  const depositRaw = depositTransaction();

  const publicAdmission = await rpcOutcome(publicRpc, 'eth_sendRawTransaction', [depositRaw]);
  ok(Boolean(publicAdmission.error), 'public txpool rejects type-0x7e');

  const preFork = await rpcOutcome(engineRpc, 'engine_forkchoiceUpdatedV2', [
    forkchoice(genesis.hash),
    attributes(genesisTimestamp + 1n, [depositRaw], true),
  ], jwtSecret);
  ok(Boolean(preFork.error), 'Engine extension rejected before activation');
  ok(
    JSON.stringify(preFork.error).includes('not active'),
    'pre-fork rejection identifies inactive extension',
  );

  const blockOne = await buildAndCanonicalize(engineRpc, jwtSecret, genesis, [], false);
  ok(BigInt(blockOne.blockNumber) === 1n, 'pre-fork empty block built');
  ok(blockOne.transactions.length === 0, 'pre-fork block has no origin transaction');
  ok(BigInt(await rpc<string>(publicRpc, 'eth_getBalance', [RECIPIENT, 'latest'])) === 0n, 'pre-fork recipient state is empty');
  await assertReplayMarkerAbsent(publicRpc, DEPOSIT_SOURCE);
  await assertReplayMarkerAbsent(publicRpc, FORCED_SOURCE);
}

async function executePostfork(
  publicRpc: string,
  engineRpc: string,
  jwtSecret: string,
): Promise<void> {
  const blockOne = await rpc<RpcBlock>(publicRpc, 'eth_getBlockByNumber', ['latest', false]);
  ok(BigInt(blockOne.number) === 1n, 'post-fork execution starts from snapshotted N-1 head');
  const depositRaw = depositTransaction();

  const forcedRaw = encodeOriginTransaction({
    sourceHash: FORCED_SOURCE,
    from: FORCED_SENDER,
    to: RECIPIENT,
    mint: 0n,
    value: 0n,
    gasLimit: 100_000n,
    data: '0x',
  });
  const blockTwo = await buildAndCanonicalize(
    engineRpc,
    jwtSecret,
    blockOne,
    [depositRaw, forcedRaw],
    true,
  );
  ok(BigInt(blockTwo.blockNumber) === 2n, 'activation block built');
  ok(blockTwo.transactions[0]?.toLowerCase() === depositRaw.toLowerCase(), 'deposit is exact payload prefix');
  ok(blockTwo.transactions[1]?.toLowerCase() === forcedRaw.toLowerCase(), 'forced call follows deposits in the origin prefix');
  const depositHash = ethers.keccak256(depositRaw).toLowerCase();
  const depositReceipt = await waitForReceipt(publicRpc, depositHash);
  ok(BigInt(depositReceipt.status) === 1n, 'deposit receipt succeeded');
  ok(BigInt(depositReceipt.type) === 0x7en, 'deposit receipt preserves type 0x7e');
  ok(BigInt(await rpc<string>(publicRpc, 'eth_getBalance', [RECIPIENT, 'latest'])) === DEPOSIT_VALUE, 'minted value reached recipient');
  ok(BigInt(await rpc<string>(publicRpc, 'eth_getTransactionCount', [SYSTEM_DEPOSITOR, 'latest'])) === 0n, 'deposit sender nonce unchanged');
  await assertReplayMarker(publicRpc, DEPOSIT_SOURCE);

  const forcedHash = ethers.keccak256(forcedRaw).toLowerCase();
  const forcedReceipt = await waitForReceipt(publicRpc, forcedHash);
  ok(BigInt(forcedReceipt.status) === 1n, 'forced-call receipt succeeded');
  ok(BigInt(await rpc<string>(publicRpc, 'eth_getTransactionCount', [FORCED_SENDER, 'latest'])) === 0n, 'forced sender nonce unchanged');
  await assertReplayMarker(publicRpc, FORCED_SOURCE);

  const userRaw = await USER_SIGNER.signTransaction({
    chainId: 420_377n,
    type: 2,
    nonce: 0,
    to: USER_DESTINATION,
    value: 1n,
    gasLimit: 21_000n,
    maxFeePerGas: 1_000_000_000n,
    maxPriorityFeePerGas: 1n,
  });
  const userHash = await rpc<string>(publicRpc, 'eth_sendRawTransaction', [userRaw]);
  const blockThree = await buildAndCanonicalize(engineRpc, jwtSecret, blockTwo, [], true);
  ok(BigInt(blockThree.blockNumber) === 3n, 'user-filling block built');
  ok(blockThree.transactions.some((raw) => raw.toLowerCase() === userRaw.toLowerCase()), 'txpool user transaction fills capacity after origin processing');
  const userReceipt = await waitForReceipt(publicRpc, userHash.toLowerCase());
  ok(BigInt(userReceipt.status) === 1n, 'user transaction after origin prefix succeeded');

  const replayAttempt = await startPayload(engineRpc, jwtSecret, blockThree, [depositRaw], true);
  if (!replayAttempt.error && replayAttempt.result?.payloadId) {
    const getReplay = await rpcOutcome(
      engineRpc,
      'engine_getPayloadV3',
      [replayAttempt.result.payloadId],
      jwtSecret,
    );
    ok(Boolean(getReplay.error), 'cross-block source replay fails during payload construction');
  } else {
    ok(Boolean(replayAttempt.error), 'cross-block source replay rejected');
  }
  const head = await rpc<RpcBlock>(publicRpc, 'eth_getBlockByNumber', ['latest', false]);
  ok(BigInt(head.number) === 3n, 'rejected replay did not advance canonical head');
}

function depositTransaction(): string {
  return encodeOriginTransaction({
    sourceHash: DEPOSIT_SOURCE,
    from: SYSTEM_DEPOSITOR,
    to: RECIPIENT,
    mint: DEPOSIT_VALUE,
    value: DEPOSIT_VALUE,
    gasLimit: 100_000n,
    data: '0x',
  });
}

async function buildAndCanonicalize(
  engineRpc: string,
  jwtSecret: string,
  parent: Pick<RpcBlock, 'hash' | 'timestamp'> | ExecutionPayload,
  transactions: string[],
  postFork: boolean,
): Promise<ExecutionPayload> {
  const started = await startPayload(engineRpc, jwtSecret, parent, transactions, postFork);
  if (started.error) throw new Error(`forkchoiceUpdated failed: ${JSON.stringify(started.error)}`);
  const payloadId = started.result?.payloadId;
  if (!payloadId) throw new Error('Engine did not return a payload ID');
  await new Promise((resolve) => setTimeout(resolve, 200));
  const envelope = await rpc<{ executionPayload: ExecutionPayload }>(
    engineRpc,
    postFork ? 'engine_getPayloadV3' : 'engine_getPayloadV2',
    [payloadId],
    jwtSecret,
  );
  const payload = envelope.executionPayload;
  const config = postFork ? teqoinConfigFor(BigInt(payload.blockNumber)) : null;
  const accepted = await rpc<{ status: string; validationError: string | null }>(
    engineRpc,
    postFork ? 'engine_newPayloadV3' : 'engine_newPayloadV2',
    postFork ? [payload, [], L1_ORIGIN_BEACON_ROOT, config] : [payload],
    jwtSecret,
  );
  if (!['VALID', 'ACCEPTED'].includes(accepted.status)) {
    throw new Error(`newPayload rejected: ${accepted.status} ${accepted.validationError || ''}`);
  }
  const finalized = await rpc<{ payloadStatus: { status: string } }>(
    engineRpc,
    postFork ? 'engine_forkchoiceUpdatedV3' : 'engine_forkchoiceUpdatedV2',
    [forkchoice(payload.blockHash)],
    jwtSecret,
  );
  if (finalized.payloadStatus.status !== 'VALID') {
    throw new Error(`forkchoice canonicalization failed: ${finalized.payloadStatus.status}`);
  }
  return payload;
}

function startPayload(
  engineRpc: string,
  jwtSecret: string,
  parent: Pick<RpcBlock, 'hash' | 'timestamp'> | ExecutionPayload,
  transactions: string[],
  postFork: boolean,
) {
  const parentHash = 'blockHash' in parent ? parent.blockHash : parent.hash;
  const parentTimestamp = BigInt(parent.timestamp);
  const timestamp = postFork
    ? maxBigInt(parentTimestamp + 5n, L1_ORIGIN_TIMESTAMP)
    : parentTimestamp + 1n;
  return rpcOutcome<{ payloadStatus: { status: string }; payloadId: string | null }>(
    engineRpc,
    postFork ? 'engine_forkchoiceUpdatedV3' : 'engine_forkchoiceUpdatedV2',
    [
      forkchoice(parentHash),
      postFork
        ? postForkAttributes(timestamp, transactions)
        : attributes(timestamp, transactions, false),
    ],
    jwtSecret,
  );
}

function attributes(timestamp: bigint, transactions: string[], noTxPool: boolean) {
  return {
    timestamp: ethers.toQuantity(timestamp),
    prevRandao: ethers.keccak256(ethers.toUtf8Bytes(`isolated-randao-${timestamp}`)),
    suggestedFeeRecipient: FEE_RECIPIENT,
    withdrawals: [],
    ...(transactions.length > 0 || noTxPool ? { transactions, noTxPool } : {}),
  };
}

function postForkAttributes(timestamp: bigint, transactions: string[]) {
  return {
    timestamp: ethers.toQuantity(timestamp),
    prevRandao: L1_ORIGIN_PREV_RANDAO,
    suggestedFeeRecipient: FEE_RECIPIENT,
    withdrawals: [],
    parentBeaconBlockRoot: L1_ORIGIN_BEACON_ROOT,
    transactions,
    noTxPool: false,
    // Both isolated post-fork blocks are in batch 1, which starts at block 2.
    teqoinConfig: teqoinConfigFor(2n),
  };
}

function teqoinConfigFor(_blockNumber: bigint) {
  return {
    schemaVersion: '0x1',
    batchNumber: '0x1',
    batchStartL2Block: '0x2',
    blocksPerBatch: '0x64',
    configVersion: '0x1',
    configHash: CONFIG_HASH,
    l2BlockGasLimit: ethers.toQuantity(30_000_000n),
    l2BlockTimeSeconds: '0x5',
    maxSequencerDriftSeconds: ethers.toQuantity(1_800n),
    maxL1OriginLagBlocks: ethers.toQuantity(192n),
    originMaxTransactionsPerBlock: ethers.toQuantity(256n),
    originMaxGasPerBlock: ethers.toQuantity(10_000_000n),
    maxForcedCallGas: ethers.toQuantity(5_000_000n),
    batchCodecVersion: '0x3',
    batchCompressionVersion: '0x1',
    l1OriginNumber: ethers.toQuantity(L1_ORIGIN_NUMBER),
    l1OriginHash: L1_ORIGIN_HASH,
    l1OriginTimestamp: ethers.toQuantity(L1_ORIGIN_TIMESTAMP),
    l1OriginPrevRandao: L1_ORIGIN_PREV_RANDAO,
    l1OriginParentBeaconBlockRoot: L1_ORIGIN_BEACON_ROOT,
  };
}

function forkchoice(headBlockHash: string) {
  return {
    headBlockHash,
    safeBlockHash: ethers.ZeroHash,
    finalizedBlockHash: ethers.ZeroHash,
  };
}

function encodeOriginTransaction(input: {
  sourceHash: string;
  from: string;
  to: string;
  mint: bigint;
  value: bigint;
  gasLimit: bigint;
  data: string;
}): string {
  const payload = ethers.encodeRlp([
    input.sourceHash,
    input.from,
    input.to,
    quantityBytes(input.mint),
    quantityBytes(input.value),
    quantityBytes(input.gasLimit),
    '0x',
    input.data,
  ]);
  return `0x${L1_ORIGIN_TYPE}${payload.slice(2)}`;
}

function quantityBytes(value: bigint): string {
  if (value < 0n) throw new Error('Negative RLP integer');
  return value === 0n ? '0x' : ethers.toBeHex(value);
}

async function assertReplayMarker(publicRpc: string, sourceHash: string): Promise<void> {
  const slot = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(['bytes32', 'bytes32'], [REPLAY_DOMAIN, sourceHash]),
  );
  const marker = await rpc<string>(publicRpc, 'eth_getStorageAt', [REPLAY_REGISTRY, slot, 'latest']);
  ok(BigInt(marker) === 1n, `source ${sourceHash} persisted in replay registry`);
}

async function verifyPersistedState(
  publicRpc: string,
  engineRpc: string,
  jwtSecret: string,
): Promise<void> {
  const head = await rpc<RpcBlock>(publicRpc, 'eth_getBlockByNumber', ['latest', false]);
  ok(BigInt(head.number) === 3n, 'canonical head survived execution-client restart');
  const beforeReplay = await rpcOutcome(engineRpc, 'engine_forkchoiceUpdatedV3', [forkchoice(head.hash)], jwtSecret);
  ok(Boolean(beforeReplay.error), 'persisted envelope alone cannot authorize forkchoice after restart');
  const replayed = await rpc<boolean>(
    engineRpc,
    'engine_authenticateTeQoinPayloadV1',
    [head.hash, teqoinConfigFor(BigInt(head.number))],
    jwtSecret,
  );
  ok(replayed, 'current head was reauthenticated through the Engine API');
  const afterReplay = await rpc<{ payloadStatus: { status: string } }>(
    engineRpc,
    'engine_forkchoiceUpdatedV3',
    [forkchoice(head.hash)],
    jwtSecret,
  );
  ok(afterReplay.payloadStatus.status === 'VALID', 'reauthenticated head is accepted by forkchoice');
  ok(BigInt(await rpc<string>(publicRpc, 'eth_getBalance', [RECIPIENT, 'latest'])) > 0n, 'recipient state survived restart');
  ok(BigInt(await rpc<string>(publicRpc, 'eth_getBalance', [USER_DESTINATION, 'latest'])) === 1n, 'post-origin user transfer survived restart');
  await assertReplayMarker(publicRpc, DEPOSIT_SOURCE);
  await assertReplayMarker(publicRpc, FORCED_SOURCE);
}

function maxBigInt(left: bigint, right: bigint): bigint {
  return left > right ? left : right;
}

async function verifyRolledBackState(publicRpc: string): Promise<void> {
  const head = await rpc<RpcBlock>(publicRpc, 'eth_getBlockByNumber', ['latest', false]);
  ok(BigInt(head.number) === 1n, 'rollback restored exact N-1 canonical head');
  ok(BigInt(await rpc<string>(publicRpc, 'eth_getBalance', [RECIPIENT, 'latest'])) === 0n, 'rollback removed post-fork recipient state');
  await assertReplayMarkerAbsent(publicRpc, DEPOSIT_SOURCE);
  await assertReplayMarkerAbsent(publicRpc, FORCED_SOURCE);
}

async function assertReplayMarkerAbsent(publicRpc: string, sourceHash: string): Promise<void> {
  const slot = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(['bytes32', 'bytes32'], [REPLAY_DOMAIN, sourceHash]),
  );
  const marker = await rpc<string>(publicRpc, 'eth_getStorageAt', [REPLAY_REGISTRY, slot, 'latest']);
  ok(BigInt(marker) === 0n, `source ${sourceHash} is absent at the pre-fork snapshot`);
}

async function waitForReceipt(publicRpc: string, transactionHash: string): Promise<Record<string, string>> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const receipt = await rpc<Record<string, string> | null>(publicRpc, 'eth_getTransactionReceipt', [transactionHash]);
    if (receipt) return receipt;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Missing receipt ${transactionHash}`);
}

async function rpc<T>(url: string, method: string, params: unknown[], jwtSecret?: string): Promise<T> {
  const outcome = await rpcOutcome<T>(url, method, params, jwtSecret);
  if (outcome.error) throw new Error(`${method}: ${JSON.stringify(outcome.error)}`);
  return outcome.result as T;
}

async function rpcOutcome<T = unknown>(
  url: string,
  method: string,
  params: unknown[],
  jwtSecret?: string,
): Promise<{ result?: T; error?: unknown }> {
  requestId += 1;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (jwtSecret) {
    headers.authorization = `Bearer ${jwt.sign(
      { iat: Math.floor(Date.now() / 1000) },
      Buffer.from(jwtSecret.replace(/^0x/, ''), 'hex'),
      { algorithm: 'HS256' },
    )}`;
  }
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }),
  });
  const body = await response.json() as { result?: T; error?: unknown };
  if (!response.ok && !body.error) throw new Error(`${method}: HTTP ${response.status}`);
  return body;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function parseMode(values: string[]): 'prepare-prefork' | 'execute-postfork' | 'verify-restart' | 'verify-rollback' {
  if (values.length !== 1) {
    throw new Error('Usage: --prepare-prefork | --execute-postfork | --verify-restart | --verify-rollback');
  }
  switch (values[0]) {
    case '--prepare-prefork': return 'prepare-prefork';
    case '--execute-postfork': return 'execute-postfork';
    case '--verify-restart': return 'verify-restart';
    case '--verify-rollback': return 'verify-rollback';
    default: throw new Error(`Unknown rehearsal mode ${values[0]}`);
  }
}

function printResult(stage: string): void {
  console.log(JSON.stringify({ ok: true, stage, assertions }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : error);
  process.exit(1);
});
