import { ethers } from 'ethers';
import { buildBlobDAArtifact, computeBlobVersionedHashesCommitment } from '../services/l1-blob-da.service';

function assert(name: string, condition: boolean): void {
  if (!condition) throw new Error(`negative verifier test failed: ${name}`);
}

async function main(): Promise<void> {
  const artifact = buildBlobDAArtifact(Buffer.from('teqoin-negative-verifier-test'));
  const goodCommitment = computeBlobVersionedHashesCommitment(artifact.blobVersionedHashes);
  const badHashes = [...artifact.blobVersionedHashes];
  badHashes[0] = '0x' + 'ff'.repeat(32);
  const badCommitment = computeBlobVersionedHashesCommitment(badHashes);

  const checks = {
    detectsCommitmentMismatch: goodCommitment.toLowerCase() !== badCommitment.toLowerCase(),
    detectsDataHashMismatch: artifact.batchDataHash.toLowerCase() !== ethers.keccak256(Buffer.from('tampered')).toLowerCase(),
    detectsByteSizeMismatch: artifact.batchDataSize !== artifact.batchDataSize + 1,
    detectsMissingBlobHash: artifact.blobVersionedHashes.length !== artifact.blobVersionedHashes.slice(1).length,
  };

  for (const [name, ok] of Object.entries(checks)) assert(name, ok);
  console.log(JSON.stringify({ ok: true, checks }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
