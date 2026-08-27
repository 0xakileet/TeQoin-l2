import assert from 'node:assert/strict';
import {
  HeliosFinalityService,
  JsonRpcBoundary,
} from '../services/l1-finality.service';

const HASH_A = `0x${'11'.repeat(32)}`;
const HASH_B = `0x${'22'.repeat(32)}`;
const PARENT = `0x${'33'.repeat(32)}`;
const STATE = `0x${'44'.repeat(32)}`;
const CHECKPOINT = `0x${'55'.repeat(32)}`;
const NOW = 1_800_000_000;

interface MockState {
  chainId: string;
  clientVersion: string;
  checkpoint: string | null;
  syncing: unknown;
  finalized: Record<string, string> | null;
  executionByHash: Record<string, string> | null;
  executionByNumber: Record<string, string> | null;
}

function baseState(): MockState {
  const block = {
    number: '0x64',
    hash: HASH_A,
    parentHash: PARENT,
    stateRoot: STATE,
    timestamp: `0x${(NOW - 120).toString(16)}`,
  };
  return {
    chainId: '0xaa36a7',
    clientVersion: 'helios-0.11.1',
    checkpoint: CHECKPOINT,
    syncing: false,
    finalized: { ...block },
    executionByHash: { ...block },
    executionByNumber: { ...block },
  };
}

class MockRpc implements JsonRpcBoundary {
  constructor(private readonly state: MockState, private readonly helios: boolean) {}

  async send(method: string, _params: unknown[]): Promise<unknown> {
    if (this.helios) {
      if (method === 'eth_chainId') return this.state.chainId;
      if (method === 'web3_clientVersion') return this.state.clientVersion;
      if (method === 'helios_getCurrentCheckpoint') return this.state.checkpoint;
      if (method === 'eth_syncing') return this.state.syncing;
      if (method === 'eth_getBlockByNumber') return this.state.finalized;
    } else {
      if (method === 'eth_getBlockByHash') return this.state.executionByHash;
      if (method === 'eth_getBlockByNumber') return this.state.executionByNumber;
    }
    throw new Error(`Unexpected mock method ${method}`);
  }
}

async function create(state: MockState): Promise<HeliosFinalityService> {
  const service = new HeliosFinalityService(
    new MockRpc(state, true),
    new MockRpc(state, false),
    11_155_111n,
    1_800,
    () => NOW,
  );
  await service.initialize();
  return service;
}

async function expectReject(name: string, mutate: (state: MockState) => void, pattern: RegExp): Promise<void> {
  const state = baseState();
  mutate(state);
  await assert.rejects(async () => {
    const service = await create(state);
    await service.getFinalizedBlock();
  }, pattern, name);
}

async function main(): Promise<void> {
  const state = baseState();
  const service = await create(state);
  const block = await service.getFinalizedBlock();
  assert.equal(block.hash, HASH_A);
  assert.equal(block.checkpoint, CHECKPOINT);

  await expectReject('wrong client', (s) => { s.clientVersion = 'geth/v1'; }, /does not identify/);
  await expectReject('wrong chain', (s) => { s.chainId = '0x1'; }, /wrong chain/);
  await expectReject('missing checkpoint', (s) => { s.checkpoint = null; }, /no non-zero verified checkpoint/);
  await expectReject('still syncing', (s) => { s.syncing = { currentBlock: '0x1' }; }, /still syncing/);
  await expectReject('stale finality', (s) => {
    s.finalized!.timestamp = `0x${(NOW - 1_801).toString(16)}`;
  }, /stale/);
  await expectReject('future timestamp', (s) => {
    s.finalized!.timestamp = `0x${(NOW + 16).toString(16)}`;
  }, /future/);
  await expectReject('execution mismatch', (s) => {
    s.executionByHash!.stateRoot = HASH_B;
  }, /disagrees/);

  state.finalized = { ...state.finalized!, number: '0x65', hash: HASH_B };
  state.executionByHash = { ...state.finalized };
  state.executionByNumber = { ...state.finalized };
  await service.getFinalizedBlock();
  state.finalized = { ...state.finalized, hash: HASH_A };
  state.executionByHash = { ...state.finalized };
  state.executionByNumber = { ...state.finalized };
  await assert.rejects(() => service.getFinalizedBlock(), /hash changed/);

  state.finalized = { ...state.finalized, number: '0x64', hash: HASH_A };
  state.executionByHash = { ...state.finalized };
  state.executionByNumber = { ...state.finalized };
  await assert.rejects(() => service.getFinalizedBlock(), /moved backward/);

  console.log('Helios finality boundary: 10 scenarios passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
