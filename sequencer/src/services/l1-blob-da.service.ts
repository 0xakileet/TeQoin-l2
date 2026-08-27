import fs from 'fs';
import path from 'path';
import { ethers } from 'ethers';
import * as cKzg from 'c-kzg';
import { setupKzg, toBlobSidecars, sidecarsToVersionedHashes, type Hex, type SetupKzgParameters } from 'viem';
import { mainnetTrustedSetupPath } from 'viem/node';

export interface BlobDAArtifact {
  batchDataHash: string;
  batchDataSize: number;
  blobVersionedHashes: string[];
  sidecars: ReturnType<typeof toBlobSidecars>;
}

const cKzgViemAdapter: SetupKzgParameters = {
  blobToKzgCommitment: cKzg.blobToKzgCommitment,
  computeBlobKzgProof: cKzg.computeBlobKzgProof,
  // c-kzg v4 expects (precompute, path), while viem expects loadTrustedSetup(path).
  loadTrustedSetup: (path: string) => cKzg.loadTrustedSetup(0, path),
};

let cachedKzg: ReturnType<typeof setupKzg> | null = null;

function resolveTrustedSetupPath(): string {
  const candidates = [
    process.env.KZG_TRUSTED_SETUP_PATH,
    mainnetTrustedSetupPath,
    path.resolve(process.cwd(), 'node_modules/viem/trusted-setups/mainnet.json'),
    '/data/TeQoin/teqoin-geth/crypto/kzg4844/trusted_setup.json',
  ].filter(Boolean) as string[];

  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error(`No KZG trusted setup found. Tried: ${candidates.join(', ')}`);
  return found;
}

function getKzg(): ReturnType<typeof setupKzg> {
  if (!cachedKzg) {
    cachedKzg = setupKzg(cKzgViemAdapter, resolveTrustedSetupPath());
  }
  return cachedKzg;
}

export function buildBlobDAArtifact(batchData: Buffer): BlobDAArtifact {
  if (batchData.length === 0) throw new Error('Cannot build blob DA artifact for empty batch data');
  const dataHex = ethers.hexlify(batchData) as Hex;
  const sidecars = toBlobSidecars({ data: dataHex, kzg: getKzg(), to: 'hex' });
  const blobVersionedHashes = sidecarsToVersionedHashes({ sidecars, to: 'hex' }).map((hash) => hash.toLowerCase());
  if (blobVersionedHashes.length === 0) throw new Error('Blob DA produced no versioned hashes');

  return {
    batchDataHash: ethers.keccak256(batchData).toLowerCase(),
    batchDataSize: batchData.length,
    blobVersionedHashes,
    sidecars,
  };
}


export function computeBlobVersionedHashesCommitment(blobVersionedHashes: string[]): string {
  if (blobVersionedHashes.length === 0) throw new Error('Cannot commit empty blob versioned hash list');
  for (const hash of blobVersionedHashes) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error(`Invalid blob versioned hash: ${hash}`);
  }
  return ethers.keccak256(ethers.concat(blobVersionedHashes)).toLowerCase();
}
