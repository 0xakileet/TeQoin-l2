import * as dotenv from 'dotenv';
import { buildBlobDAArtifact } from '../services/l1-blob-da.service';

dotenv.config();

function main(): void {
  const size = Math.max(1, Number(process.argv.find((arg) => arg.startsWith('--size='))?.split('=')[1] || '350000'));
  const data = Buffer.alloc(size);
  for (let i = 0; i < data.length; i++) data[i] = i % 251;
  const artifact = buildBlobDAArtifact(data);
  console.log(JSON.stringify({
    ok: true,
    batchDataSize: artifact.batchDataSize,
    batchDataHash: artifact.batchDataHash,
    blobCount: artifact.blobVersionedHashes.length,
    blobVersionedHashes: artifact.blobVersionedHashes,
    firstSidecarSizes: artifact.sidecars.slice(0, 2).map((sidecar) => ({
      blobBytes: typeof sidecar.blob === 'string' ? (sidecar.blob.length - 2) / 2 : sidecar.blob.length,
      commitmentBytes: typeof sidecar.commitment === 'string' ? (sidecar.commitment.length - 2) / 2 : sidecar.commitment.length,
      proofBytes: typeof sidecar.proof === 'string' ? (sidecar.proof.length - 2) / 2 : sidecar.proof.length,
    })),
  }, null, 2));
}

main();
