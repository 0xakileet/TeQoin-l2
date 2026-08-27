import * as dotenv from 'dotenv';
import { ethers } from 'ethers';
import { buildBlobDAArtifact, computeBlobVersionedHashesCommitment } from '../services/l1-blob-da.service';

dotenv.config();

const ABI = [
  'function submitStateBatchWithBlob(uint256 batchNumber,uint256 l2StartBlock,uint256 l2EndBlock,bytes32 preStateRoot,bytes32 postStateRoot,bytes32 transactionsRoot,bytes32 withdrawalsRoot,bytes32[] blobVersionedHashes,bytes32 batchDataHash,uint256 batchDataSize) external',
];

async function main(): Promise<void> {
  const size = Math.max(1, Number(process.argv.find((arg) => arg.startsWith('--size='))?.split('=')[1] || '388045'));
  const data = Buffer.alloc(size);
  for (let i = 0; i < data.length; i++) data[i] = i % 251;

  const blobArtifact = buildBlobDAArtifact(data);
  const iface = new ethers.Interface(ABI);
  const calldata = iface.encodeFunctionData('submitStateBatchWithBlob', [
    1n,
    1n,
    100n,
    ethers.keccak256(ethers.toUtf8Bytes('pre')),
    ethers.keccak256(ethers.toUtf8Bytes('post')),
    ethers.keccak256(ethers.toUtf8Bytes('txroot')),
    ethers.keccak256(ethers.toUtf8Bytes('withdrawalsroot')),
    blobArtifact.blobVersionedHashes,
    blobArtifact.batchDataHash,
    blobArtifact.batchDataSize,
  ]);

  const wallet = ethers.Wallet.createRandom();
  const signed = await wallet.signTransaction({
    type: 3,
    chainId: 11155111,
    nonce: 0,
    to: '0x000000000000000000000000000000000000dEaD',
    value: 0,
    gasLimit: 2_000_000n,
    maxFeePerGas: ethers.parseUnits('30', 'gwei'),
    maxPriorityFeePerGas: ethers.parseUnits('1', 'gwei'),
    maxFeePerBlobGas: ethers.parseUnits('2', 'gwei'),
    data: calldata,
    blobs: blobArtifact.sidecars.map((sidecar) => ({
      data: sidecar.blob,
      commitment: sidecar.commitment,
      proof: sidecar.proof,
    })),
    blobVersionedHashes: blobArtifact.blobVersionedHashes,
  });

  console.log(JSON.stringify({
    ok: true,
    batchDataSize: blobArtifact.batchDataSize,
    blobCount: blobArtifact.blobVersionedHashes.length,
    blobCommitment: computeBlobVersionedHashesCommitment(blobArtifact.blobVersionedHashes),
    batchDataHash: blobArtifact.batchDataHash,
    calldataBytes: (calldata.length - 2) / 2,
    signedType3Prefix: signed.slice(0, 4),
    signedBytes: (signed.length - 2) / 2,
  }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
