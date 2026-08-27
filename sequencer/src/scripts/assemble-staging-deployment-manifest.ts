import * as dotenv from 'dotenv';
import { createHash } from 'crypto';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'fs';
import { dirname, resolve } from 'path';
import {
  GenesisActiveCheckpoint,
  isGenesisActiveCheckpoint,
  loadAndVerifyCheckpoint,
  sortForCanonicalJson,
} from '../services/testnet-hardfork-checkpoint';
import {
  StagingL1PhaseAManifest,
  StagingL2BootstrapManifest,
  assembleUnsignedStagingManifest,
} from '../services/staging-manifest-assembler';
import { StagingDeploymentManifestUnsigned } from '../services/staging-deployment-manifest';

dotenv.config();

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function main(): void {
  const genesisPath = resolve(required('STAGING_GENESIS_FILE'));
  const checkpointPath = resolve(required('TESTNET_HARDFORK_CHECKPOINT_PATH'));
  const l1Path = resolve(required('STAGING_L1_PHASE_A_MANIFEST_PATH'));
  const l2Path = resolve(required('STAGING_L2_BOOTSTRAP_MANIFEST_PATH'));
  const componentsPath = resolve(required('STAGING_COMPONENT_IDENTITIES_PATH'));
  const output = resolve(
    process.env.STAGING_DEPLOYMENT_MANIFEST_UNSIGNED_OUTPUT
      || 'deployments/staging/deployment-manifest.unsigned.json',
  );

  const checkpoint = loadAndVerifyCheckpoint(checkpointPath);
  if (!isGenesisActiveCheckpoint(checkpoint)) throw new Error('Staging checkpoint is not genesis-active');
  const genesisFileSha256 = sha256File(genesisPath);
  const l1 = readJson<StagingL1PhaseAManifest>(l1Path);
  const l2 = readJson<StagingL2BootstrapManifest>(l2Path);
  const components = readJson<StagingDeploymentManifestUnsigned['components']>(componentsPath);
  const manifest = assembleUnsignedStagingManifest({
    releaseId: required('STAGING_RELEASE_ID'),
    createdAt: required('STAGING_RELEASE_CREATED_AT'),
    genesisFileSha256,
    checkpoint: checkpoint as GenesisActiveCheckpoint,
    l1,
    l2,
    components,
    artifacts: [
      artifact('genesis', process.env.STAGING_GENESIS_BUNDLE_PATH || 'network/genesis.json', genesisPath),
      artifact('checkpoint', process.env.STAGING_CHECKPOINT_BUNDLE_PATH || 'network/checkpoint.json', checkpointPath),
      artifact('l1-phase-a', process.env.STAGING_L1_MANIFEST_BUNDLE_PATH || 'deployments/l1-phase-a.json', l1Path),
      artifact('l2-bootstrap', process.env.STAGING_L2_MANIFEST_BUNDLE_PATH || 'deployments/l2-bootstrap.json', l2Path),
      artifact(
        'component-identities',
        process.env.STAGING_COMPONENT_IDENTITIES_BUNDLE_PATH || 'network/component-identities.json',
        componentsPath,
      ),
    ],
  });

  mkdirSync(dirname(output), { recursive: true });
  const temporary = `${output}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(sortForCanonicalJson(manifest), null, 2)}\n`, { mode: 0o644 });
  renameSync(temporary, output);
  chmodSync(output, 0o644);
  console.log(JSON.stringify({
    ok: true,
    output,
    releaseId: manifest.releaseId,
    checkpointHash: manifest.checkpoint.manifestHash,
    genesisFileSha256,
    contracts: Object.keys(manifest.contracts).length,
    artifacts: manifest.artifacts.length,
    signer: manifest.signer,
  }, null, 2));
}

function artifact(name: string, path: string, source: string): StagingDeploymentManifestUnsigned['artifacts'][number] {
  return { name, path, sha256: sha256File(source), required: true };
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
