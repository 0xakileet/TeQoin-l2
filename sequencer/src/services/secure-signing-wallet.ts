import {
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'fs';
import { isAbsolute, resolve } from 'path';
import { ethers } from 'ethers';

export type EncryptedSigningWallet = ethers.Wallet | ethers.HDNodeWallet;

interface ExternalSecretFileOptions {
  label: string;
  maxBytes: number;
  worktreeRoot?: string;
}

/**
 * Resolves an owner-only secret file while rejecting repository paths, links,
 * non-regular files, and unexpectedly large inputs.
 */
export function secureExternalSecretFile(
  path: string,
  options: ExternalSecretFileOptions,
): string {
  if (!path || !isAbsolute(path)) {
    throw new Error(`${options.label} path must be absolute`);
  }

  const absolute = resolve(path);
  const linkStat = lstatSync(absolute);
  if (linkStat.isSymbolicLink()) {
    throw new Error(`${options.label} cannot be a symbolic link: ${absolute}`);
  }

  const canonical = realpathSync(absolute);
  const worktree = realpathSync(options.worktreeRoot || resolve(__dirname, '../..'));
  if (canonical === worktree || canonical.startsWith(`${worktree}/`)) {
    throw new Error(`${options.label} must be outside the Git worktree`);
  }

  const stat = statSync(canonical);
  if (!stat.isFile()) throw new Error(`${options.label} must be a regular file: ${canonical}`);
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(`${options.label} must be owner-only (0600 or stricter): ${canonical}`);
  }
  if (stat.nlink !== 1) {
    throw new Error(`${options.label} must not have hard links: ${canonical}`);
  }
  if (stat.size <= 0 || stat.size > options.maxBytes) {
    throw new Error(`${options.label} has an invalid size: ${canonical}`);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`${options.label} must be owned by the deployment user: ${canonical}`);
  }
  return canonical;
}

export async function loadEncryptedSigningWallet(
  keystoreFile: string,
  passwordFile: string,
): Promise<EncryptedSigningWallet> {
  const keystorePath = secureExternalSecretFile(keystoreFile, {
    label: 'Encrypted signer keystore',
    maxBytes: 2 * 1024 * 1024,
  });
  const passwordPath = secureExternalSecretFile(passwordFile, {
    label: 'Encrypted signer password file',
    maxBytes: 16 * 1024,
  });
  const encrypted = readFileSync(keystorePath, 'utf8');
  const password = stripSingleTerminalNewline(readFileSync(passwordPath, 'utf8'));
  if (!password) throw new Error('Encrypted signer password file is empty');
  if (password.includes('\n') || password.includes('\r')) {
    throw new Error('Encrypted signer password file must contain exactly one line');
  }
  return ethers.Wallet.fromEncryptedJson(encrypted, password);
}

function stripSingleTerminalNewline(value: string): string {
  if (value.endsWith('\r\n')) return value.slice(0, -2);
  if (value.endsWith('\n')) return value.slice(0, -1);
  return value;
}
