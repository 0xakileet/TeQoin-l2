import { ethers } from 'ethers';

type SendTask<T> = () => Promise<T>;

interface SharedSignerState {
  provider: ethers.JsonRpcProvider;
  signer: ethers.NonceManager;
}

const sharedSigners = new Map<string, SharedSignerState>();
const sendLocks = new Map<string, Promise<void>>();

function getSignerKey(rpcUrl: string, privateKey: string): string {
  return `${rpcUrl}::${privateKey.toLowerCase()}`;
}

export function getSharedL1Signer(
  rpcUrl: string,
  privateKey: string
): { provider: ethers.JsonRpcProvider; signer: ethers.NonceManager; key: string } {
  const key = getSignerKey(rpcUrl, privateKey);
  const existing = sharedSigners.get(key);

  if (existing) {
    return { ...existing, key };
  }

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const signer = new ethers.NonceManager(new ethers.Wallet(privateKey, provider));
  const state = { provider, signer };
  sharedSigners.set(key, state);

  return { ...state, key };
}

export function isRecoverableL1NonceError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes('replacement fee too low') ||
    message.includes('replacement transaction underpriced') ||
    message.includes('already known') ||
    message.includes('nonce too low')
  );
}

export async function recoverSharedL1SignerNonce(signerKey: string): Promise<number | null> {
  const shared = sharedSigners.get(signerKey);
  if (!shared) {
    return null;
  }

  shared.signer.reset();

  try {
    return await shared.signer.getNonce('pending');
  } catch {
    return null;
  }
}

export async function runWithL1SendLock<T>(
  signerKey: string,
  task: SendTask<T>
): Promise<T> {
  const previous = sendLocks.get(signerKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });

  const chain = previous.then(() => current);
  sendLocks.set(signerKey, chain);

  await previous;

  try {
    // Always resync the NonceManager immediately before signing while holding
    // the per-key lock. A receipt timeout can leave ethers' local nonce ahead
    // of the node's accepted pending nonce; without this, later sends become
    // high-nonce queued transactions that can never mine until the gap closes.
    await recoverSharedL1SignerNonce(signerKey);
    return await task();
  } finally {
    release();
    if (sendLocks.get(signerKey) === chain) {
      sendLocks.delete(signerKey);
    }
  }
}
