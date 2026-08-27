import * as dotenv from 'dotenv';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'fs';
import { dirname, resolve } from 'path';
import {
  StagingDeploymentManifestUnsigned,
  assertStagingReleaseSignerPolicy,
  signStagingManifestWithSigner,
  validateStagingManifestUnsigned,
  verifyStagingManifest,
} from '../services/staging-deployment-manifest';
import { loadEncryptedSigningWallet } from '../services/secure-signing-wallet';

dotenv.config();

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

async function main(): Promise<void> {
  if (process.env.STAGING_MANIFEST_SIGNER_PRIVATE_KEY?.trim()) {
    throw new Error('Raw STAGING_MANIFEST_SIGNER_PRIVATE_KEY is forbidden; use an encrypted keystore');
  }

  const input = resolve(required('STAGING_DEPLOYMENT_MANIFEST_UNSIGNED_PATH'));
  const output = resolve(required('STAGING_DEPLOYMENT_MANIFEST_OUTPUT_PATH'));
  if (input === output) throw new Error('Signed staging manifest output must differ from unsigned input');
  if (existsSync(output)) throw new Error(`Refusing to overwrite an existing signed manifest: ${output}`);

  const parsed = JSON.parse(readFileSync(input, 'utf8')) as StagingDeploymentManifestUnsigned
    & { manifestHash?: unknown; signature?: unknown };
  if ('manifestHash' in parsed || 'signature' in parsed) {
    throw new Error('Staging manifest signing input must be unsigned');
  }
  validateStagingManifestUnsigned(parsed);
  assertStagingReleaseSignerPolicy(parsed);

  const wallet = await loadEncryptedSigningWallet(
    required('STAGING_MANIFEST_SIGNER_KEYSTORE_FILE'),
    required('STAGING_MANIFEST_SIGNER_KEYSTORE_PASSWORD_FILE'),
  );
  const signed = await signStagingManifestWithSigner(parsed, wallet);
  verifyStagingManifest(signed, signed.manifestHash);
  assertStagingReleaseSignerPolicy(signed);

  mkdirSync(dirname(output), { recursive: true });
  const temporary = `${output}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(signed, null, 2)}\n`, { mode: 0o644, flag: 'wx' });
  renameSync(temporary, output);
  chmodSync(output, 0o644);

  console.log(JSON.stringify({
    ok: true,
    output,
    releaseId: signed.releaseId,
    manifestHash: signed.manifestHash,
    signer: signed.signer,
  }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
