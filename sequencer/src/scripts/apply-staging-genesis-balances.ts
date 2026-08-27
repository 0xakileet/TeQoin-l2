import * as dotenv from 'dotenv';
import { ethers } from 'ethers';
import {
  STAGING_L2_SYSTEM_DEPLOYMENT_COUNT,
} from '../services/staging-genesis';
import {
  STAGING_GENESIS_BALANCES_WEI,
  STAGING_L2_CHAIN_ID,
  STAGING_OPERATIONAL_ADDRESSES,
} from '../services/staging-network';

dotenv.config();

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

async function main(): Promise<void> {
  const rpcUrl = required('STAGING_L2_BOOTSTRAP_RPC_URL');
  requireLoopbackRpc(rpcUrl);
  const provider = new ethers.JsonRpcProvider(rpcUrl, undefined, { staticNetwork: true });
  try {
    const network = await provider.getNetwork();
    if (network.chainId !== STAGING_L2_CHAIN_ID) {
      throw new Error(`Wrong staging L2 chain expected=${STAGING_L2_CHAIN_ID} actual=${network.chainId}`);
    }
    const phase = process.env.STAGING_BALANCE_PHASE?.trim() || 'final';
    if (!['predeploy', 'final'].includes(phase)) throw new Error(`Unsupported STAGING_BALANCE_PHASE ${phase}`);
    const allocations = [
      [
        'deployer',
        STAGING_OPERATIONAL_ADDRESSES.deployer,
        STAGING_GENESIS_BALANCES_WEI.deployer,
        phase === 'final' ? STAGING_L2_SYSTEM_DEPLOYMENT_COUNT : 0,
      ],
      ['sequencer', STAGING_OPERATIONAL_ADDRESSES.sequencer, STAGING_GENESIS_BALANCES_WEI.sequencer, 0],
      [
        'feeOracleUpdater',
        STAGING_OPERATIONAL_ADDRESSES.feeOracleUpdater,
        STAGING_GENESIS_BALANCES_WEI.feeOracleUpdater,
        0,
      ],
    ] as const;
    for (const [, address, balance] of allocations) {
      // Anvil versions differ between returning `true` and `null`. The
      // authoritative check is the complete account-state read below.
      await provider.send('anvil_setBalance', [address, ethers.toQuantity(balance)]);
    }
    const verified: Record<string, { address: string; balanceWei: string }> = {};
    for (const [name, rawAddress, expected, expectedNonce] of allocations) {
      const address = ethers.getAddress(rawAddress);
      const [balance, nonce, code] = await Promise.all([
        provider.getBalance(address),
        provider.getTransactionCount(address, 'latest'),
        provider.getCode(address),
      ]);
      if (balance !== expected || nonce !== expectedNonce || code !== '0x') {
        throw new Error(`Bootstrap EOA state mismatch for ${name}`);
      }
      verified[name] = { address, balanceWei: balance.toString() };
    }
    console.log(JSON.stringify({ ok: true, phase, chainId: network.chainId.toString(), allocations: verified }, null, 2));
  } finally {
    await provider.destroy();
  }
}

function requireLoopbackRpc(value: string): void {
  const url = new URL(value);
  if (url.protocol !== 'http:') throw new Error('Staging bootstrap RPC must use loopback HTTP');
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname)) {
    throw new Error('Staging bootstrap RPC must be loopback');
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
