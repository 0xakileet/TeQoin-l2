import { existsSync, mkdirSync, renameSync, writeFileSync, readFileSync } from 'fs';
import { join } from 'path';
import { ethers } from 'ethers';

export interface StoredBatchArtifactInput {
  epochId?: string;
  batchNumber: bigint;
  l2StartBlock: bigint;
  l2EndBlock: bigint;
  l1TxHash?: string | null;
  chainId: number;
  diamondAddress: string;
  wireHash: string;
  wireSize: number;
  codecVersion?: number;
  headerVersion?: number;
  headerHash?: string | null;
  outputRoot?: string | null;
  submitCalldata?: string | null;
  compressionVersion?: number | null;
  rawData: Buffer;
  compressionAlgorithm?: string | null;
  compressedData?: Buffer | null;
  compressedSize?: number | null;
  compressionRatio?: number | null;
  l1DataAvailability?: {
    mode: 'none' | 'calldata' | 'blob';
    daCommitment?: string | null;
    daDataHash?: string | null;
    daByteSize?: number | null;
    blobVersionedHashes?: string[] | null;
  } | null;
}

export interface BatchArtifactManifest {
  schema: 'teqoin.batchArtifact.v1' | 'teqoin.batchArtifact.v2';
  epochId?: string;
  batchNumber: string;
  l2StartBlock: string;
  l2EndBlock: string;
  chainId: number;
  diamondAddress: string;
  l1TxHash: string | null;
  codecVersion: number;
  header: null | {
    version: number;
    headerHash: string;
    outputRoot: string;
    submitCalldataHash: string;
  };
  wireHash: string;
  wireSize: number;
  rawObject: string;
  rawSha256: string;
  rawKeccak256: string;
  compression: null | {
    algorithm: string;
    compressedObject: string;
    compressedSize: number;
    compressedSha256: string;
    compressedKeccak256: string;
    ratio: number | null;
  };
  l1DataAvailability: {
    mode: 'none' | 'calldata' | 'blob';
    daCommitment: string | null;
    daDataHash: string | null;
    daByteSize: number | null;
    blobVersionedHashes: string[] | null;
    payloadObject: string | null;
    payloadEncoding: 'raw-codec' | 'zstd-codec' | null;
    reconstruction: string;
  };
  storage: {
    localDir: string;
    canonicalDA: 'ethereum-l1';
    externalObjectStore: 'none';
  };
  createdAt: string;
  signer: string;
  manifestHash: string;
  signature: string;
}

export interface ArtifactStoreVerification {
  ok: boolean;
  errors: string[];
  manifest: BatchArtifactManifest | null;
  remoteChecked: boolean;
}

function defaultStoreDir(): string {
  return process.env.BATCH_ARTIFACT_STORE_DIR || '/data/TeQoin/batch-artifact-store';
}

function signingKey(requireDedicated: boolean): string | null {
  if (requireDedicated) return process.env.BATCH_ARTIFACT_SIGNER_PRIVATE_KEY || null;
  return process.env.BATCH_ARTIFACT_SIGNER_PRIVATE_KEY || process.env.SEQUENCER_PRIVATE_KEY || null;
}

function sha256(data: Buffer): string {
  return ethers.sha256(data).toLowerCase();
}

function keccak(data: Buffer): string {
  return ethers.keccak256(data).toLowerCase();
}

function sortForCanonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortForCanonicalJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, nested]) => [key, sortForCanonicalJson(nested)])
    );
  }
  return value;
}

function canonicalManifestPayload(manifest: Omit<BatchArtifactManifest, 'manifestHash' | 'signature'>): string {
  return JSON.stringify(sortForCanonicalJson(manifest));
}

function atomicWrite(path: string, data: Buffer | string): void {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

export class BatchArtifactStore {
  constructor(
    private readonly rootDir: string = defaultStoreDir(),
    private readonly requireDedicatedSigningKey = false,
  ) {
    mkdirSync(this.rootDir, { recursive: true });
  }

  batchDir(batchNumber: bigint | string, epochId?: string): string {
    return epochId
      ? join(this.rootDir, safeEpochId(epochId), String(batchNumber))
      : join(this.rootDir, String(batchNumber));
  }

  manifestPath(batchNumber: bigint | string, epochId?: string): string {
    return join(this.batchDir(batchNumber, epochId), 'manifest.json');
  }

  hasManifest(batchNumber: bigint | string, epochId?: string): boolean {
    return existsSync(this.manifestPath(batchNumber, epochId));
  }

  async publish(input: StoredBatchArtifactInput): Promise<BatchArtifactManifest> {
    const key = signingKey(this.requireDedicatedSigningKey);
    if (!key) throw new Error('Missing artifact signing key: set BATCH_ARTIFACT_SIGNER_PRIVATE_KEY or SEQUENCER_PRIVATE_KEY');

    const signer = new ethers.Wallet(key);
    const epochId = input.epochId ? safeEpochId(input.epochId) : undefined;
    const codecVersion = input.codecVersion ?? 1;
    const schema = codecVersion >= 3 || epochId
      ? 'teqoin.batchArtifact.v2' as const
      : 'teqoin.batchArtifact.v1' as const;
    const dir = this.batchDir(input.batchNumber, epochId);
    mkdirSync(dir, { recursive: true });

    const rawObject = 'batch.raw.bin';
    const compressedObject = input.compressedData ? `batch.${input.compressionAlgorithm || 'compressed'}.bin` : null;
    atomicWrite(join(dir, rawObject), input.rawData);
    if (input.compressedData && compressedObject) atomicWrite(join(dir, compressedObject), input.compressedData);

    const l1DA = input.l1DataAvailability || { mode: 'none' as const };
    const daUsesCompressedCodec = schema === 'teqoin.batchArtifact.v2' && l1DA.mode !== 'none';
    if (daUsesCompressedCodec && (!input.compressedData || !compressedObject)) {
      throw new Error('Artifact V2 Ethereum DA requires persisted compressed Codec V3 bytes');
    }
    if (schema === 'teqoin.batchArtifact.v2') {
      if (
        input.headerVersion !== 5
        || !input.headerHash
        || !input.outputRoot
        || !input.submitCalldata
        || codecVersion !== 3
        || input.compressionVersion !== 1
      ) {
        throw new Error('Artifact V2 requires Header V5, Codec V3, and compression version 1 metadata');
      }
    }
    const daPayload = l1DA.mode === 'none'
      ? null
      : daUsesCompressedCodec
        ? input.compressedData!
        : input.rawData;
    if (daPayload) {
      const expectedHash = keccak(daPayload);
      if (l1DA.daDataHash?.toLowerCase() !== expectedHash) {
        throw new Error(`L1 DA data hash mismatch expected=${expectedHash} supplied=${l1DA.daDataHash}`);
      }
      if (l1DA.daByteSize !== daPayload.length) {
        throw new Error(`L1 DA byte size mismatch expected=${daPayload.length} supplied=${l1DA.daByteSize}`);
      }
    }
    const unsigned = {
      schema,
      ...(epochId ? { epochId } : {}),
      batchNumber: input.batchNumber.toString(),
      l2StartBlock: input.l2StartBlock.toString(),
      l2EndBlock: input.l2EndBlock.toString(),
      chainId: input.chainId,
      diamondAddress: input.diamondAddress,
      l1TxHash: input.l1TxHash || null,
      codecVersion,
      header: schema === 'teqoin.batchArtifact.v2' ? {
        version: input.headerVersion!,
        headerHash: input.headerHash!.toLowerCase(),
        outputRoot: input.outputRoot!.toLowerCase(),
        submitCalldataHash: ethers.keccak256(input.submitCalldata!).toLowerCase(),
      } : null,
      wireHash: input.wireHash.toLowerCase(),
      wireSize: input.wireSize,
      rawObject,
      rawSha256: sha256(input.rawData),
      rawKeccak256: keccak(input.rawData),
      compression: input.compressedData && compressedObject ? {
        algorithm: input.compressionAlgorithm || 'unknown',
        compressedObject,
        compressedSize: input.compressedSize ?? input.compressedData.length,
        compressedSha256: sha256(input.compressedData),
        compressedKeccak256: keccak(input.compressedData),
        ratio: input.compressionRatio ?? null,
      } : null,
      l1DataAvailability: {
        mode: l1DA.mode,
        daCommitment: l1DA.daCommitment?.toLowerCase() || null,
        daDataHash: l1DA.daDataHash?.toLowerCase() || null,
        daByteSize: l1DA.daByteSize ?? null,
        blobVersionedHashes: l1DA.blobVersionedHashes?.map((hash) => hash.toLowerCase()) || null,
        payloadObject: l1DA.mode === 'none' ? null : daUsesCompressedCodec ? compressedObject : rawObject,
        payloadEncoding: l1DA.mode === 'none' ? null : daUsesCompressedCodec ? 'zstd-codec' as const : 'raw-codec' as const,
        reconstruction: l1DA.mode === 'calldata'
          ? schema === 'teqoin.batchArtifact.v2'
            ? 'Fetch submitBatchCalldata Header V5 payload, verify compressedDataHash, decompress zstd, then decode Codec V3.'
            : 'Fetch L1 transaction input and decode submitStateBatchWithCalldata(..., bytes batchData).'
          : l1DA.mode === 'blob'
            ? schema === 'teqoin.batchArtifact.v2'
              ? 'Fetch type-3 transaction sidecars, order by transaction blobVersionedHashes, recover compressedByteSize bytes, verify Header V5, decompress zstd, then decode Codec V3.'
              : 'Fetch L1 blob sidecars by transaction blobVersionedHashes and decode canonical batch bytes.'
            : 'Legacy/non-DA batch; local artifact is non-canonical helper only.',
      },
      storage: {
        localDir: dir,
        canonicalDA: 'ethereum-l1' as const,
        externalObjectStore: 'none' as const,
      },
      createdAt: new Date().toISOString(),
      signer: await signer.getAddress(),
    };

    const payload = canonicalManifestPayload(unsigned);
    const manifestHash = ethers.keccak256(ethers.toUtf8Bytes(payload)).toLowerCase();
    const signature = await signer.signMessage(ethers.getBytes(manifestHash));
    const manifest: BatchArtifactManifest = { ...unsigned, manifestHash, signature };
    atomicWrite(this.manifestPath(input.batchNumber, epochId), JSON.stringify(manifest, null, 2));
    return manifest;
  }

  readManifest(batchNumber: bigint | string, epochId?: string): BatchArtifactManifest | null {
    const path = this.manifestPath(batchNumber, epochId);
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf8')) as BatchArtifactManifest;
  }

  async verify(batchNumber: bigint | string, epochId?: string): Promise<ArtifactStoreVerification> {
    const manifest = this.readManifest(batchNumber, epochId);
    const errors: string[] = [];
    if (!manifest) return { ok: false, errors: ['manifest missing'], manifest: null, remoteChecked: false };

    const { manifestHash, signature, ...unsigned } = manifest;
    const payload = canonicalManifestPayload(unsigned);
    const computedManifestHash = ethers.keccak256(ethers.toUtf8Bytes(payload)).toLowerCase();
    if (computedManifestHash !== manifestHash.toLowerCase()) {
      errors.push(`manifest hash mismatch computed=${computedManifestHash} manifest=${manifestHash}`);
    }

    try {
      const recovered = ethers.verifyMessage(ethers.getBytes(manifestHash), signature);
      if (recovered.toLowerCase() !== manifest.signer.toLowerCase()) {
        errors.push(`manifest signature signer mismatch recovered=${recovered} signer=${manifest.signer}`);
      }
    } catch (error: any) {
      errors.push(`manifest signature invalid: ${error?.message || String(error)}`);
    }

    const verifyBlob = (label: string, data: Buffer, expectedSha256: string, expectedKeccak: string, expectedSize: number): void => {
      if (sha256(data) !== expectedSha256.toLowerCase()) errors.push(`${label} sha256 mismatch`);
      if (keccak(data) !== expectedKeccak.toLowerCase()) errors.push(`${label} keccak mismatch`);
      if (data.length !== expectedSize) errors.push(`${label} size mismatch actual=${data.length} manifest=${expectedSize}`);
    };

    try {
      const artifactDir = this.batchDir(batchNumber, manifest.epochId || epochId);
      const raw = readFileSync(join(artifactDir, manifest.rawObject));
      verifyBlob('raw', raw, manifest.rawSha256, manifest.rawKeccak256, manifest.wireSize);
      if (manifest.rawKeccak256.toLowerCase() !== manifest.wireHash.toLowerCase()) errors.push('raw keccak does not match wireHash');
      if (
        (manifest.l1DataAvailability.mode === 'calldata' || manifest.l1DataAvailability.mode === 'blob')
        && manifest.l1DataAvailability.payloadEncoding !== 'zstd-codec'
      ) {
        if (manifest.l1DataAvailability.daDataHash?.toLowerCase() !== manifest.rawKeccak256.toLowerCase()) {
          errors.push('L1 DA data hash does not match canonical raw artifact keccak');
        }
        if (manifest.l1DataAvailability.daByteSize !== manifest.wireSize) {
          errors.push('L1 DA byte size does not match canonical raw artifact size');
        }
      }
    } catch (error: any) {
      errors.push(`raw artifact unreadable: ${error?.message || String(error)}`);
    }

    if (manifest.compression) {
      try {
        const compressed = readFileSync(join(
          this.batchDir(batchNumber, manifest.epochId || epochId),
          manifest.compression.compressedObject,
        ));
        verifyBlob('compressed', compressed, manifest.compression.compressedSha256, manifest.compression.compressedKeccak256, manifest.compression.compressedSize);
        if (manifest.l1DataAvailability.payloadEncoding === 'zstd-codec') {
          if (manifest.l1DataAvailability.daDataHash?.toLowerCase() !== manifest.compression.compressedKeccak256.toLowerCase()) {
            errors.push('L1 DA data hash does not match compressed Codec V3 artifact');
          }
          if (manifest.l1DataAvailability.daByteSize !== manifest.compression.compressedSize) {
            errors.push('L1 DA byte size does not match compressed Codec V3 artifact');
          }
          if (manifest.l1DataAvailability.payloadObject !== manifest.compression.compressedObject) {
            errors.push('L1 DA payload object does not identify compressed Codec V3 bytes');
          }
        }
      } catch (error: any) {
        errors.push(`compressed artifact unreadable: ${error?.message || String(error)}`);
      }
    }

    return { ok: errors.length === 0, errors, manifest, remoteChecked: false };
  }
}

function safeEpochId(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) {
    throw new Error(`Invalid artifact epoch id: ${value}`);
  }
  return value;
}
