import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
import { ethers } from 'ethers';

dotenv.config();

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

async function main(): Promise<void> {
  const batchArg = arg('batch');
  if (!batchArg) {
    throw new Error('Usage: npm run fraudproof:verify-l1-blob-da -- --batch=<batchNumber>');
  }

  const batchNumber = BigInt(batchArg);
  const artifactBase = process.env.BATCH_ARTIFACT_STORE_PATH || '/data/TeQoin/batch-artifact-store';
  const manifestPath = path.join(artifactBase, batchNumber.toString(), 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  if (manifest.l1DataAvailability?.mode !== 'blob') {
    throw new Error(`Batch ${batchNumber} manifest is not blob DA mode`);
  }

  const provider = new ethers.JsonRpcProvider(process.env.L1_RPC_URL);
  const diamondAddress = process.env.L1_DIAMOND_ADDRESS;
  if (!diamondAddress) {
    throw new Error('Missing L1_DIAMOND_ADDRESS');
  }

  const sequencerFacet = new ethers.Contract(
    diamondAddress,
    ['function getBatchDACommitment(uint256) view returns (uint8,bytes32,bytes32,uint256)'],
    provider
  );

  const tx = await provider.getTransaction(manifest.l1TxHash);
  if (!tx) {
    throw new Error(`L1 transaction not found: ${manifest.l1TxHash}`);
  }

  const txBlobHashes = (tx.blobVersionedHashes || []).map((hash: string) => hash.toLowerCase());
  const manifestBlobHashes = (manifest.l1DataAvailability.blobVersionedHashes || []).map((hash: string) => hash.toLowerCase());
  const expectedCommitment = ethers.solidityPackedKeccak256(
    manifestBlobHashes.map(() => 'bytes32'),
    manifestBlobHashes
  );
  const [daMode, daCommitment, daDataHash, daByteSize] = await sequencerFacet.getBatchDACommitment(batchNumber);

  const result = {
    batchNumber: batchNumber.toString(),
    txHash: manifest.l1TxHash,
    txType: tx.type,
    onchainDaMode: Number(daMode),
    onchainDaCommitment: daCommitment,
    expectedCommitment,
    onchainDaDataHash: daDataHash,
    manifestWireHash: manifest.wireHash,
    onchainDaByteSize: daByteSize.toString(),
    manifestWireSize: String(manifest.wireSize),
    txBlobVersionedHashes: txBlobHashes,
    manifestBlobVersionedHashes: manifestBlobHashes,
    checks: {
      txIsBlob: tx.type === 3,
      modeIsBlob: Number(daMode) === 2,
      txHashesMatchManifest: JSON.stringify(txBlobHashes) === JSON.stringify(manifestBlobHashes),
      commitmentMatches: daCommitment.toLowerCase() === expectedCommitment.toLowerCase(),
      dataHashMatches: daDataHash.toLowerCase() === String(manifest.wireHash).toLowerCase(),
      byteSizeMatches: daByteSize.toString() === String(manifest.wireSize),
    },
  };

  console.log(JSON.stringify(result, null, 2));

  for (const [name, ok] of Object.entries(result.checks)) {
    if (!ok) {
      throw new Error(`Blob DA verification failed: ${name}`);
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
