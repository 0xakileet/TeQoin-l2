import { mkdirSync, renameSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { ethers } from 'ethers';
import {
  CandidateBatchV5Builder,
  NativeBatchHeaderV5,
} from '../services/candidate-batch-v5-builder';
import {
  CANDIDATE_SEQUENCER_ABI,
  unwrapCandidateBatchRecordResult,
} from '../services/candidate-settlement-abi';

const GENESIS_PARENT_HASH = ethers.id('TEQOIN_BATCH_GENESIS_V5').toLowerCase();
const CONFIG_ABI = [
  'function configVersion() view returns (uint256)',
  'function configHashAtVersion(uint256 version) view returns (bytes32)',
  'function blocksPerBatch() view returns (uint256)',
  'function batchCodecVersion() view returns (uint32)',
  'function batchCompressionVersion() view returns (uint32)',
  'function requiredDaModeAtVersion(uint256 batchNumber,uint256 version) view returns (uint8)',
];

let assertions = 0;

function ok(condition: unknown, message: string): asserts condition {
  assertions += 1;
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

async function main(): Promise<void> {
  const l1Provider = new ethers.JsonRpcProvider(required('ISOLATED_L1_RPC_URL'));
  const l2Provider = new ethers.JsonRpcProvider(required('ISOLATED_L2_RPC_URL'));
  const l1Diamond = ethers.getAddress(required('CANDIDATE_L1_DIAMOND'));
  const systemConfigAddress = ethers.getAddress(required('CANDIDATE_SYSTEM_CONFIG'));
  const l2Bridge = ethers.getAddress(required('CANDIDATE_L2_BRIDGE'));
  const messagePasser = ethers.getAddress(required('CANDIDATE_L2_MESSAGE_PASSER'));
  const l2Block = BigInt(required('CANDIDATE_ARTIFACT_L2_BLOCK'));
  const wallet = new ethers.Wallet(required('ISOLATED_L1_PRIVATE_KEY'), l1Provider);
  const native = require(
    process.env.TEQOIN_CORE_NATIVE_PATH || '/data/TeQoin/teqoin-core',
  ) as NativeBatchHeaderV5;

  try {
    const [l1Network, l2Network] = await Promise.all([
      l1Provider.getNetwork(),
      l2Provider.getNetwork(),
    ]);
    ok(l1Network.chainId === BigInt(required('ISOLATED_EXPECTED_L1_CHAIN_ID')), 'isolated L1 chain ID');
    ok(l2Network.chainId === 420_377n, 'isolated L2 chain ID');

    const sequencer = new ethers.Contract(l1Diamond, CANDIDATE_SEQUENCER_ABI, l1Provider);
    const config = new ethers.Contract(systemConfigAddress, CONFIG_ABI, l1Provider);
    const state = await sequencer.latestBatchState();
    const latestBatch = BigInt(state.latestBatch ?? state[0]);
    const latestL2Block = BigInt(state.latestL2Block ?? state[1]);
    ok(latestBatch === 0n, 'candidate starts from batch zero anchor');
    ok(latestL2Block + 1n === l2Block, 'artifact starts immediately after checkpoint');
    ok(await sequencer.isProposer(wallet.address), 'Blob signer is an authorized proposer');

    const genesisResult = await sequencer.batchRecord(0n);
    const genesis = unwrapCandidateBatchRecordResult(genesisResult);
    ok(String(genesis.headerHash ?? genesis[0]).toLowerCase() === GENESIS_PARENT_HASH, 'batch zero uses Header V5 genesis parent');
    const configVersion = BigInt(await config.configVersion());
    const [configHash, blocksPerBatch, codecVersion, compressionVersion, requiredDaMode] = await Promise.all([
      config.configHashAtVersion(configVersion),
      config.blocksPerBatch(),
      config.batchCodecVersion(),
      config.batchCompressionVersion(),
      config.requiredDaModeAtVersion(1n, configVersion),
    ]);
    ok(BigInt(blocksPerBatch) === 1n, 'rehearsal uses one-block candidate batches');
    ok(BigInt(codecVersion) === 3n, 'Codec V3 is active');
    ok(BigInt(compressionVersion) === 1n, 'zstd compression V1 is active');
    ok(BigInt(requiredDaMode) === 2n, 'Blob DA is mandatory from batch one');

    const l1Origin = await l1Provider.getBlock('latest');
    if (!l1Origin?.hash) throw new Error('Missing isolated L1 origin block');
    const artifact = await new CandidateBatchV5Builder(l2Provider, native).build({
      l2ChainId: l2Network.chainId,
      l1ChainId: l1Network.chainId,
      settlementContract: l1Diamond,
      l2Bridge,
      l2MessagePasser: messagePasser,
      batchNumber: 1n,
      l2StartBlock: l2Block,
      l2EndBlock: l2Block,
      configVersion,
      configHash: String(configHash),
      forcedQueueStart: 0n,
      parentBatchHash: GENESIS_PARENT_HASH,
      blockMetadata: new Map([[l2Block, {
        l1OriginNumber: BigInt(l1Origin.number),
        l1OriginHash: l1Origin.hash,
        deposits: [],
        forcedCalls: [],
      }]]),
    });
    ok(artifact.codec.summary.transactionCount === 1, 'real EIP-2718 transaction encoded');
    ok(artifact.codec.receiptCount === 1, 'real receipt encoded');
    ok(artifact.codec.rawTransactionBytes > 0, 'raw transaction bytes retained');
    ok(artifact.header.header.daMode === '2', 'Header V5 declares Blob DA');
    ok(artifact.blob.blobVersionedHashes.length > 0, 'Blob sidecars generated');

    const feeData = await l1Provider.getFeeData();
    const maxPriorityFeePerGas = feeData.maxPriorityFeePerGas ?? 1_000_000_000n;
    const maxFeePerGas = feeData.maxFeePerGas ?? 10_000_000_000n;
    const sidecars = artifact.blob.sidecars.map((sidecar) => ({
      data: sidecar.blob,
      commitment: sidecar.commitment,
      proof: sidecar.proof,
    }));
    const signed = await wallet.signTransaction({
      type: 3,
      chainId: l1Network.chainId,
      nonce: await l1Provider.getTransactionCount(wallet.address, 'pending'),
      to: l1Diamond,
      value: 0n,
      gasLimit: 3_000_000n,
      maxFeePerGas,
      maxPriorityFeePerGas,
      maxFeePerBlobGas: 10_000_000_000n,
      data: artifact.header.submitCalldata,
      blobs: sidecars,
      blobVersionedHashes: artifact.blob.blobVersionedHashes,
    });
    const parsed = ethers.Transaction.from(signed);
    ok(parsed.type === 3, 'signed transaction is EIP-4844 type 3');
    ok(
      parsed.blobVersionedHashes?.map(lower).join(',') === artifact.blob.blobVersionedHashes.map(lower).join(','),
      'signed transaction binds exact artifact blob hashes',
    );

    const response = await l1Provider.broadcastTransaction(signed);
    const receipt = await response.wait();
    if (!receipt) throw new Error('Missing Blob transaction receipt');
    ok(receipt.status === 1, 'candidate Blob batch transaction succeeded');
    const rpcTransaction = await l1Provider.send('eth_getTransactionByHash', [response.hash]) as {
      type: string;
      blobVersionedHashes?: string[];
      input: string;
    };
    ok(BigInt(rpcTransaction.type) === 3n, 'L1 RPC reports transaction type 3');
    ok(
      rpcTransaction.blobVersionedHashes?.map(lower).join(',')
        === artifact.blob.blobVersionedHashes.map(lower).join(','),
      'L1 RPC reports the expected blob hashes',
    );
    ok(rpcTransaction.input.toLowerCase() === artifact.header.submitCalldata.toLowerCase(), 'L1 calldata is exact Header V5 submission');

    const acceptedState = await sequencer.latestBatchState();
    ok(BigInt(acceptedState.latestBatch ?? acceptedState[0]) === 1n, 'candidate advanced to batch one');
    ok(BigInt(acceptedState.latestL2Block ?? acceptedState[1]) === l2Block, 'candidate anchored exact L2 terminal block');
    const recordResult = await sequencer.batchRecord(1n);
    const record = unwrapCandidateBatchRecordResult(recordResult);
    ok(String(record.headerHash ?? record[0]).toLowerCase() === artifact.header.headerHash.toLowerCase(), 'on-chain Header V5 hash matches artifact');
    ok(BigInt(record.daMode ?? record[25]) === 2n, 'on-chain record stores Blob DA mode');
    ok(BigInt(record.daBlobCount ?? record[26]) === BigInt(artifact.blob.blobVersionedHashes.length), 'on-chain record stores exact blob count');
    ok(String(record.l2EndBlockHash ?? record[31]).toLowerCase() === artifact.codec.summary.terminalBlockHash.toLowerCase(), 'terminal L2 block hash is committed');
    ok(String(record.l2MessagePasserStorageRoot ?? record[32]).toLowerCase() === artifact.messagePasserStorageRoot.toLowerCase(), 'message-passer storage root is committed');

    const output = resolve(process.env.ISOLATED_CANDIDATE_ARTIFACT_OUTPUT || '/tmp/teqoin-isolated-candidate-v5.json');
    const report = {
      schema: 'teqoin.isolatedCandidateBlobRehearsal.v1',
      ok: true,
      l1TransactionHash: response.hash,
      l1BlockNumber: receipt.blockNumber,
      l2Block: l2Block.toString(),
      header: artifact.header,
      codec: {
        hash: artifact.codec.summary.hash,
        size: artifact.codec.data.length,
        dataBase64: artifact.codec.data.toString('base64'),
      },
      compression: {
        hash: ethers.keccak256(artifact.compression.data),
        size: artifact.compression.data.length,
        dataBase64: artifact.compression.data.toString('base64'),
      },
      blobVersionedHashes: artifact.blob.blobVersionedHashes,
      // Anvil has no consensus client. The next rehearsal stage serves these
      // exact KZG sidecars behind a Beacon-API-shaped HTTP boundary so the
      // independent verifier exercises its normal L1 execution + Beacon path.
      testBeaconSidecars: artifact.blob.sidecars.map((sidecar, index) => ({
        index: String(index),
        blob: sidecar.blob,
        kzg_commitment: sidecar.commitment,
        kzg_proof: sidecar.proof,
      })),
      assertions,
    };
    mkdirSync(dirname(output), { recursive: true });
    const temporary = `${output}.tmp-${process.pid}`;
    writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, output);
    console.log(JSON.stringify({
      ok: true,
      assertions,
      output,
      l1TransactionHash: response.hash,
      l2Block: l2Block.toString(),
      headerHash: artifact.header.headerHash,
      codecBytes: artifact.codec.data.length,
      compressedBytes: artifact.compression.data.length,
      blobCount: artifact.blob.blobVersionedHashes.length,
    }, null, 2));
  } finally {
    await Promise.all([l1Provider.destroy(), l2Provider.destroy()]);
  }
}

function lower(value: string): string {
  return value.toLowerCase();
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
