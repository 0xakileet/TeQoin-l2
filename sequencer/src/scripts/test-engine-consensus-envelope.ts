import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import {
  EngineAPIClient,
  ExecutionPayloadV3,
  PayloadAttributes,
  TeQoinEngineConfigEnvelope,
} from '../engine/engine-api-client';
import { deriveDeterministicTimestamp } from '../services/system-config-proof.service';

const UINT64_MAX = (1n << 64n) - 1n;

assert.equal(deriveDeterministicTimestamp({
  parentTimestamp: 1_000n,
  originTimestamp: 900n,
  blockTimeSeconds: 5n,
  maxSequencerDriftSeconds: 1_800n,
}), 1_005n, 'exact cadence');
assert.equal(deriveDeterministicTimestamp({
  parentTimestamp: 1_000n,
  originTimestamp: 1_100n,
  blockTimeSeconds: 5n,
  maxSequencerDriftSeconds: 1_800n,
}), 1_100n, 'authenticated origin jump');
assert.equal(deriveDeterministicTimestamp({
  parentTimestamp: 2_795n,
  originTimestamp: 1_000n,
  blockTimeSeconds: 5n,
  maxSequencerDriftSeconds: 1_800n,
}), 2_800n, 'exact drift boundary');
assert.throws(() => deriveDeterministicTimestamp({
  parentTimestamp: 2_796n,
  originTimestamp: 1_000n,
  blockTimeSeconds: 5n,
  maxSequencerDriftSeconds: 1_800n,
}), /drift/, 'drift plus one');
assert.throws(() => deriveDeterministicTimestamp({
  parentTimestamp: UINT64_MAX,
  originTimestamp: UINT64_MAX,
  blockTimeSeconds: 1n,
  maxSequencerDriftSeconds: 1n,
}), /uint64/, 'cadence overflow');
assert.throws(() => deriveDeterministicTimestamp({
  parentTimestamp: 1n,
  originTimestamp: 1n,
  blockTimeSeconds: 0n,
  maxSequencerDriftSeconds: 1n,
}), /Invalid/, 'zero cadence');

void testEngineJsonShape().then(() => {
  console.log('Engine consensus-envelope tests: PASS');
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function testEngineJsonShape(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'teqoin-engine-envelope-'));
  const secretPath = join(directory, 'jwt.hex');
  const jwtSecret = '11'.repeat(32);
  writeFileSync(secretPath, jwtSecret, { mode: 0o600 });

  const requests: Array<{
    method: string;
    params: unknown[];
    authorization: string;
    serialized: string;
  }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const serialized = String(init?.body ?? '');
    const body = JSON.parse(serialized) as { method: string; params: unknown[] };
    const headers = new Headers(init?.headers);
    requests.push({
      method: body.method,
      params: body.params,
      authorization: headers.get('authorization') ?? '',
      serialized,
    });
    const result = body.method === 'engine_forkchoiceUpdatedV3'
      ? { payloadStatus: { status: 'VALID', latestValidHash: null, validationError: null }, payloadId: '0x0102030405060708' }
      : body.method === 'engine_newPayloadV3'
        ? { status: 'VALID', latestValidHash: hash(90), validationError: null }
        : true;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const client = new EngineAPIClient('http://engine.invalid', secretPath);
    const config = envelope();
    const attributes: PayloadAttributes = {
      timestamp: '0x3ed',
      prevRandao: config.l1OriginPrevRandao,
      suggestedFeeRecipient: ethers.ZeroAddress,
      withdrawals: [],
      parentBeaconBlockRoot: config.l1OriginParentBeaconBlockRoot,
      transactions: [],
      noTxPool: false,
      teqoinConfig: config,
    };
    await client.forkchoiceUpdatedV3({
      headBlockHash: hash(1),
      safeBlockHash: ethers.ZeroHash,
      finalizedBlockHash: ethers.ZeroHash,
    }, attributes);
    await client.newPayloadV3(payload(), [], config.l1OriginParentBeaconBlockRoot, config);
    await client.authenticateTeQoinPayloadV1(hash(90), config);

    assert.equal(requests.length, 3);
    assert.equal(requests[0].method, 'engine_forkchoiceUpdatedV3');
    assert.equal(requests[0].params.length, 2);
    const sentAttributes = requests[0].params[1] as PayloadAttributes;
    assert.deepEqual(sentAttributes.teqoinConfig, config);
    assert.equal(sentAttributes.parentBeaconBlockRoot, config.l1OriginParentBeaconBlockRoot);
    assert.equal(sentAttributes.prevRandao, config.l1OriginPrevRandao);
    assert.equal(sentAttributes.noTxPool, false);

    assert.equal(requests[1].method, 'engine_newPayloadV3');
    assert.equal(requests[1].params.length, 4, 'TeQoin newPayload V3 has the authenticated fourth parameter');
    assert.deepEqual(requests[1].params[1], []);
    assert.equal(requests[1].params[2], config.l1OriginParentBeaconBlockRoot);
    assert.deepEqual(requests[1].params[3], config);

    assert.equal(requests[2].method, 'engine_authenticateTeQoinPayloadV1');
    assert.deepEqual(requests[2].params, [hash(90), config]);
    for (const request of requests) {
      assert.match(request.authorization, /^Bearer /);
      assert.equal(request.serialized.includes(jwtSecret), false, 'JWT secret is absent from request bodies');
    }
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(directory, { recursive: true, force: true });
  }
}

function envelope(): TeQoinEngineConfigEnvelope {
  return {
    schemaVersion: '0x1',
    batchNumber: '0x1',
    batchStartL2Block: '0x64',
    blocksPerBatch: '0x64',
    configVersion: '0x1',
    configHash: hash(10),
    l2BlockGasLimit: ethers.toQuantity(30_000_000n),
    l2BlockTimeSeconds: '0x5',
    maxSequencerDriftSeconds: ethers.toQuantity(1_800n),
    maxL1OriginLagBlocks: ethers.toQuantity(192n),
    originMaxTransactionsPerBlock: ethers.toQuantity(256n),
    originMaxGasPerBlock: ethers.toQuantity(10_000_000n),
    maxForcedCallGas: ethers.toQuantity(5_000_000n),
    batchCodecVersion: '0x3',
    batchCompressionVersion: '0x1',
    l1OriginNumber: '0xa',
    l1OriginHash: hash(11),
    l1OriginTimestamp: '0x3e8',
    l1OriginPrevRandao: hash(12),
    l1OriginParentBeaconBlockRoot: hash(13),
  };
}

function payload(): ExecutionPayloadV3 {
  return {
    parentHash: hash(89),
    feeRecipient: ethers.ZeroAddress,
    stateRoot: hash(20),
    receiptsRoot: hash(21),
    logsBloom: `0x${'00'.repeat(256)}`,
    prevRandao: hash(12),
    blockNumber: '0x64',
    gasLimit: ethers.toQuantity(30_000_000n),
    gasUsed: '0x0',
    timestamp: '0x3ed',
    extraData: '0x',
    baseFeePerGas: '0x8',
    blockHash: hash(90),
    transactions: [],
    withdrawals: [],
    blobGasUsed: '0x0',
    excessBlobGas: '0x0',
  };
}

function hash(value: number): string {
  return `0x${value.toString(16).padStart(64, '0')}`;
}
