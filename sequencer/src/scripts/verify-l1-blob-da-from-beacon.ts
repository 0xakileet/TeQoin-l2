import * as dotenv from 'dotenv';
import { ethers } from 'ethers';
import { commitmentToVersionedHash, hexToBytes, type Hex } from 'viem';

dotenv.config();

const ABI = [
  'event BatchStateCommitmentSubmitted(uint256 indexed batchNumber,uint256 l2StartBlock,uint256 indexed l2EndBlock,bytes32 preStateRoot,bytes32 postStateRoot,bytes32 transactionsRoot,bytes32 withdrawalsRoot,address indexed sequencer,uint256 timestamp)',
  'function getBatchDACommitment(uint256 batchNumber) view returns (uint8 daMode,bytes32 daCommitment,bytes32 daDataHash,uint256 daByteSize)',
  'function getStateCommitment(uint256 batchNumber) view returns (uint256 l2StartBlock,uint256 l2EndBlock,bytes32 preStateRoot,bytes32 postStateRoot,bytes32 transactionsRoot,bytes32 withdrawalsRoot,uint256 timestamp,address sequencer,bool exists)',
];

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

async function fetchJson(url: string): Promise<any> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} while fetching ${url}: ${await res.text()}`);
  return await res.json();
}

async function getBeaconGenesisTime(beaconUrl: string): Promise<number> {
  const configured = process.env.L1_BEACON_GENESIS_TIME;
  if (configured) return Number(configured);
  const json = await fetchJson(`${beaconUrl.replace(/\/$/, '')}/eth/v1/beacon/genesis`);
  return Number(json.data.genesis_time);
}

async function findBatchTx(provider: ethers.JsonRpcProvider, diamond: ethers.Contract, batchNumber: bigint): Promise<string> {
  const fromBlock = Number(process.env.L1_DA_VERIFY_FROM_BLOCK || 0);
  const latest = await provider.getBlockNumber();
  const chunk = Number(process.env.L1_DA_VERIFY_LOG_CHUNK || 50_000);
  const filter = diamond.filters.BatchStateCommitmentSubmitted(batchNumber);

  for (let end = latest; end >= fromBlock; end -= chunk) {
    const start = Math.max(fromBlock, end - chunk + 1);
    const logs = await diamond.queryFilter(filter, start, end);
    if (logs.length > 0) return logs[logs.length - 1].transactionHash;
  }
  throw new Error(`No BatchStateCommitmentSubmitted event found for batch ${batchNumber}`);
}

async function main(): Promise<void> {
  const batchArg = arg('batch');
  if (!batchArg) throw new Error('Usage: npm run fraudproof:verify-l1-blob-from-beacon -- --batch=<batch> [--tx=<txHash>]');

  const batchNumber = BigInt(batchArg);
  const provider = new ethers.JsonRpcProvider(process.env.L1_RPC_URL);
  const diamondAddress = process.env.L1_DIAMOND_ADDRESS;
  const beaconUrl = process.env.L1_BEACON_API_URL;
  if (!diamondAddress) throw new Error('Missing L1_DIAMOND_ADDRESS');
  if (!beaconUrl) throw new Error('Missing L1_BEACON_API_URL');

  const diamond = new ethers.Contract(diamondAddress, ABI, provider);
  const txHash = arg('tx') || await findBatchTx(provider, diamond, batchNumber);
  const tx = await provider.getTransaction(txHash);
  if (!tx) throw new Error(`L1 tx not found: ${txHash}`);
  if (tx.type !== 3) throw new Error(`Tx ${txHash} is not an EIP-4844 blob tx; type=${tx.type}`);

  const receipt = await provider.getTransactionReceipt(txHash);
  if (!receipt) throw new Error(`Receipt not found: ${txHash}`);
  const block = await provider.getBlock(receipt.blockNumber);
  if (!block) throw new Error(`Execution block not found: ${receipt.blockNumber}`);

  const genesisTime = await getBeaconGenesisTime(beaconUrl);
  const secondsPerSlot = Number(process.env.L1_SECONDS_PER_SLOT || 12);
  const expectedSlot = Math.floor((block.timestamp - genesisTime) / secondsPerSlot);
  const expectedHashes = (tx.blobVersionedHashes || []).map((hash: string) => hash.toLowerCase());
  if (expectedHashes.length === 0) throw new Error(`Tx ${txHash} has no blobVersionedHashes`);

  const rootUrl = beaconUrl.replace(/\/$/, '');
  let matchedSidecars: any[] = [];
  let matchedSlot = expectedSlot;
  for (const slot of [expectedSlot, expectedSlot - 1, expectedSlot + 1]) {
    const json = await fetchJson(`${rootUrl}/eth/v1/beacon/blob_sidecars/${slot}`);
    const data = json.data || [];
    const withHashes = data.map((sidecar: any) => ({
      ...sidecar,
      versionedHash: commitmentToVersionedHash({ commitment: sidecar.kzg_commitment as Hex, to: 'hex' }).toLowerCase(),
    }));
    matchedSidecars = expectedHashes.map((hash) => withHashes.find((sidecar: any) => sidecar.versionedHash === hash)).filter(Boolean);
    if (matchedSidecars.length === expectedHashes.length) {
      matchedSlot = slot;
      break;
    }
  }

  if (matchedSidecars.length !== expectedHashes.length) {
    throw new Error(`Missing blob sidecars: expected ${expectedHashes.length}, matched ${matchedSidecars.length}`);
  }

  const [daMode, daCommitment, daDataHash, daByteSize] = await diamond.getBatchDACommitment(batchNumber);
  const expectedSize = Number(daByteSize);
  if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
    throw new Error(`Invalid on-chain blob DA byte size: ${daByteSize.toString()}`);
  }

  const orderedBlobs = expectedHashes.map((hash) => {
    const sidecar = matchedSidecars.find((candidate: any) => candidate.versionedHash === hash);
    if (!sidecar) throw new Error(`Missing sidecar for ${hash}`);
    return sidecar.blob as Hex;
  });
  const reconstructedBytes = reconstructViemBlobPayload(orderedBlobs, expectedSize);
  const reconstructedHash = ethers.keccak256(reconstructedBytes).toLowerCase();
  const expectedCommitment = ethers.keccak256(ethers.concat(expectedHashes));
  const codec = await verifyCodecAndCommitment(diamond, batchNumber, reconstructedBytes, hasFlag('skip-codec'));

  const result = {
    batchNumber: batchNumber.toString(),
    txHash,
    executionBlock: receipt.blockNumber,
    beaconSlot: matchedSlot,
    blobCount: expectedHashes.length,
    reconstructedSize: reconstructedBytes.length,
    reconstructedHash,
    onchain: {
      daMode: Number(daMode),
      daCommitment,
      daDataHash,
      daByteSize: daByteSize.toString(),
    },
    codec,
    checks: {
      modeIsBlob: Number(daMode) === 2,
      commitmentMatchesTxBlobs: daCommitment.toLowerCase() === expectedCommitment.toLowerCase(),
      dataHashMatchesReconstructedBlobData: daDataHash.toLowerCase() === reconstructedHash,
      byteSizeMatchesReconstructedBlobData: daByteSize.toString() === String(reconstructedBytes.length),
    },
  };

  console.log(JSON.stringify(result, null, 2));
  for (const [name, ok] of Object.entries(result.checks)) {
    if (!ok) throw new Error(`L1-first blob DA verification failed: ${name}`);
  }
  for (const [name, ok] of Object.entries(result.codec.checks)) {
    if (!ok) throw new Error(`L1-first blob DA codec verification failed: ${name}`);
  }
}

async function verifyCodecAndCommitment(
  diamond: ethers.Contract,
  batchNumber: bigint,
  reconstructedBytes: Uint8Array,
  skipCodec: boolean,
): Promise<Record<string, any>> {
  if (skipCodec) {
    return {
      skipped: true,
      reason: '--skip-codec supplied',
      checks: {
        codecAvailable: true,
        codecValidationPassed: true,
        l1CommitmentExists: true,
        batchNumberMatches: true,
        l2StartBlockMatches: true,
        l2EndBlockMatches: true,
        preStateRootMatches: true,
        postStateRootMatches: true,
        transactionsRootMatches: true,
        withdrawalsRootMatches: true,
      },
    };
  }

  const nativePath = process.env.TEQOIN_CORE_NATIVE_PATH || '/data/TeQoin/teqoin-core';
  const core = require(nativePath);
  const validation = core.validateBatch(Buffer.from(reconstructedBytes));
  const decoded = core.decodeBatchSummary(Buffer.from(reconstructedBytes));
  const commitment = await diamond.getStateCommitment(batchNumber) as [bigint, bigint, string, string, string, string, bigint, string, boolean];
  const onChain = {
    l2StartBlock: commitment[0].toString(),
    l2EndBlock: commitment[1].toString(),
    preStateRoot: commitment[2].toLowerCase(),
    postStateRoot: commitment[3].toLowerCase(),
    transactionsRoot: commitment[4].toLowerCase(),
    withdrawalsRoot: commitment[5].toLowerCase(),
    timestamp: commitment[6].toString(),
    sequencer: commitment[7],
    exists: commitment[8],
  };
  const decodedSummary = {
    batchNumber: String(decoded.batchNumber),
    l2StartBlock: String(decoded.l2StartBlock),
    l2EndBlock: String(decoded.l2EndBlock),
    preStateRoot: String(decoded.preStateRoot).toLowerCase(),
    postStateRoot: String(decoded.postStateRoot).toLowerCase(),
    transactionsRoot: String(decoded.transactionsRoot).toLowerCase(),
    withdrawalsRoot: String(decoded.withdrawalsRoot).toLowerCase(),
    hash: String(decoded.hash).toLowerCase(),
    size: Number(decoded.size),
  };

  return {
    skipped: false,
    validation,
    decoded: decodedSummary,
    onChain,
    checks: {
      codecAvailable: true,
      codecValidationPassed: Boolean(validation.valid),
      l1CommitmentExists: Boolean(onChain.exists),
      batchNumberMatches: decodedSummary.batchNumber === batchNumber.toString(),
      l2StartBlockMatches: decodedSummary.l2StartBlock === onChain.l2StartBlock,
      l2EndBlockMatches: decodedSummary.l2EndBlock === onChain.l2EndBlock,
      preStateRootMatches: decodedSummary.preStateRoot === onChain.preStateRoot,
      postStateRootMatches: decodedSummary.postStateRoot === onChain.postStateRoot,
      transactionsRootMatches: decodedSummary.transactionsRoot === onChain.transactionsRoot,
      withdrawalsRootMatches: decodedSummary.withdrawalsRoot === onChain.withdrawalsRoot,
    },
  };
}

function reconstructViemBlobPayload(blobs: Hex[], expectedSize: number): Uint8Array {
  const payload = new Uint8Array(blobs.length * 4096 * 31);
  let position = 0;

  for (const blob of blobs) {
    const bytes = hexToBytes(blob);
    if (bytes.length !== 131072) {
      throw new Error(`Invalid blob byte length ${bytes.length}; expected 131072`);
    }

    for (let offset = 0; offset < bytes.length; offset += 32) {
      // viem's toBlobs stores 31 payload bytes in each field element and
      // reserves the first byte as 0x00 so the field element stays below the
      // BLS modulus. Do not use fromBlobs() here: it relies on an in-band
      // 0x80 terminator, which is unsafe for arbitrary compressed binary data.
      payload.set(bytes.slice(offset + 1, offset + 32), position);
      position += 31;
    }
  }

  if (position < expectedSize) {
    throw new Error(`Blob payload too short: reconstructed capacity ${position}, expected ${expectedSize}`);
  }

  return payload.slice(0, expectedSize);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
