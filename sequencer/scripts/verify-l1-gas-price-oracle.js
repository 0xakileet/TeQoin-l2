#!/usr/bin/env node
const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');
const { ethers } = require('ethers');

dotenv.config({ path: path.join(__dirname, '..', '.env'), quiet: true });

async function main() {
  const oracleAddress = process.env.L1_GAS_PRICE_ORACLE_ADDRESS;
  const artifact = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'out', 'L1GasPriceOracle.sol', 'L1GasPriceOracle.json'), 'utf8'));
  const l1Provider = new ethers.JsonRpcProvider(process.env.L1_RPC_URL);
  const l2Provider = new ethers.JsonRpcProvider(process.env.L2_RPC_URL);
  const wallet = new ethers.Wallet(process.env.SEQUENCER_PRIVATE_KEY, l2Provider);
  const oracle = new ethers.Contract(oracleAddress, artifact.abi, wallet);

  const code = await l2Provider.getCode(oracleAddress);
  if (code === '0x') throw new Error('No contract code at oracle address');

  const before = await oracle.getOracleData();
  const l1Block = await l1Provider.getBlock('latest');
  const baseFee = l1Block.baseFeePerGas || 1n;
  let blobFee = ethers.parseUnits('1', 'gwei');
  try {
    const raw = await l1Provider.send('eth_blobBaseFee', []);
    const parsed = BigInt(raw);
    if (parsed > 0n) blobFee = parsed;
  } catch {}
  const compression = BigInt(process.env.L1_GAS_PRICE_ORACLE_COMPRESSION_RATIO || '500000');

  await oracle.setL1GasData.staticCall(baseFee, blobFee, compression);
  const tx = await oracle.setL1GasData(baseFee, blobFee, compression, { gasLimit: 120000n });
  const receipt = await tx.wait(1);

  const after = await oracle.getOracleData();
  const sample = '0x0001020304050000ff';
  const fee = await oracle.getL1Fee(sample);
  const breakdown = await oracle.getFeeBreakdown(sample);

  console.log(JSON.stringify({
    oracleAddress,
    codeBytes: (code.length - 2) / 2,
    owner: await oracle.owner(),
    sequencer: await oracle.sequencer(),
    updateTx: receipt.hash,
    updateStatus: receipt.status,
    updateBlock: receipt.blockNumber,
    l1ObservedBlock: l1Block.number,
    before: before.map((v) => typeof v === 'bigint' ? v.toString() : v),
    after: after.map((v) => typeof v === 'bigint' ? v.toString() : v),
    sampleFee: fee.toString(),
    sampleBreakdown: breakdown.map((v) => typeof v === 'bigint' ? v.toString() : v),
  }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
