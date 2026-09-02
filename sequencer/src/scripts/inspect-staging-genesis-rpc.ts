import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import * as dotenv from 'dotenv';
import { ethers } from 'ethers';
import { StagingGenesisDocument, validateStagingGenesis } from '../services/staging-genesis';
import { STAGING_L2_CHAIN_ID } from '../services/staging-network';

dotenv.config();

interface RpcBlockZero {
  number: string;
  hash: string;
  parentHash: string;
  stateRoot: string;
  timestamp: string;
  gasLimit: string;
  gasUsed: string;
  baseFeePerGas: string;
  transactions: unknown[];
}

interface RpcProof {
  address: string;
  balance: string;
  codeHash: string;
  nonce: string;
  storageHash: string;
  storageProof: unknown[];
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

async function main(): Promise<void> {
  const rpcUrl = required('STAGING_GENESIS_RPC_URL');
  requireLoopbackRpc(rpcUrl);
  const genesisPath = resolve(required('STAGING_GENESIS_PATH'));
  const outputPath = resolve(required('STAGING_GENESIS_INSPECTION_OUTPUT'));
  const genesis = JSON.parse(readFileSync(genesisPath, 'utf8')) as StagingGenesisDocument;
  validateStagingGenesis(genesis);
  const provider = new ethers.JsonRpcProvider(rpcUrl, undefined, { staticNetwork: true });
  try {
    const network = await provider.getNetwork();
    if (network.chainId !== STAGING_L2_CHAIN_ID) throw new Error('Staging genesis RPC chain ID mismatch');
    const block = await provider.send('eth_getBlockByNumber', ['0x0', false]) as RpcBlockZero | null;
    if (!block) throw new Error('Staging genesis RPC did not return block zero');
    assertBlockZero(block, genesis);

    const accounts: Record<string, {
      balanceWei: string;
      nonce: string;
      codeHash: string;
      storageRoot: string;
    }> = {};
    for (const [rawAddress, allocation] of Object.entries(genesis.alloc)) {
      const address = ethers.getAddress(rawAddress);
      const proof = await provider.send('eth_getProof', [address, [], '0x0']) as RpcProof;
      if (ethers.getAddress(proof.address) !== address || proof.storageProof.length !== 0) {
        throw new Error(`Malformed account proof for ${address}`);
      }
      const expectedBalance = BigInt(allocation.balance ?? '0x0');
      const expectedNonce = BigInt(allocation.nonce ?? '0x0');
      const expectedCodeHash = ethers.keccak256(allocation.code ?? '0x').toLowerCase();
      if (
        BigInt(proof.balance) !== expectedBalance
        || BigInt(proof.nonce) !== expectedNonce
        || proof.codeHash.toLowerCase() !== expectedCodeHash
      ) throw new Error(`Genesis account proof mismatch for ${address}`);
      accounts[address.toLowerCase()] = {
        balanceWei: expectedBalance.toString(),
        nonce: expectedNonce.toString(),
        codeHash: proof.codeHash.toLowerCase(),
        storageRoot: proof.storageHash.toLowerCase(),
      };
    }
    const messagePasser = genesis._teqoin.systemContracts.l2MessagePasser.toLowerCase();
    const output = {
      schema: 'teqoin.stagingGenesisInspection.v1',
      chainId: network.chainId.toString(),
      blockZero: {
        hash: block.hash.toLowerCase(),
        stateRoot: block.stateRoot.toLowerCase(),
        parentHash: block.parentHash.toLowerCase(),
        timestamp: BigInt(block.timestamp).toString(),
        gasLimit: BigInt(block.gasLimit).toString(),
        gasUsed: BigInt(block.gasUsed).toString(),
        baseFeePerGas: BigInt(block.baseFeePerGas).toString(),
      },
      l2MessagePasserStorageRoot: accounts[messagePasser].storageRoot,
      accounts: Object.fromEntries(Object.entries(accounts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    };
    writePublicJsonAtomic(outputPath, output);
    console.log(JSON.stringify({ ok: true, output: outputPath, ...output }, null, 2));
  } finally {
    await provider.destroy();
  }
}

function assertBlockZero(block: RpcBlockZero, genesis: StagingGenesisDocument): void {
  if (
    BigInt(block.number) !== 0n
    || block.hash === ethers.ZeroHash
    || block.parentHash.toLowerCase() !== ethers.ZeroHash
    || BigInt(block.timestamp) !== BigInt(genesis.timestamp)
    || BigInt(block.gasLimit) !== BigInt(genesis.gasLimit)
    || BigInt(block.gasUsed) !== 0n
    || BigInt(block.baseFeePerGas) !== BigInt(genesis.baseFeePerGas)
    || block.transactions.length !== 0
    || !ethers.isHexString(block.stateRoot, 32)
  ) throw new Error('Staging genesis block-zero header mismatch');
}

function requireLoopbackRpc(value: string): void {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname)) {
    throw new Error('Staging genesis inspection RPC must be loopback HTTP');
  }
}

function writePublicJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 });
  renameSync(temporary, path);
  chmodSync(path, 0o644);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
