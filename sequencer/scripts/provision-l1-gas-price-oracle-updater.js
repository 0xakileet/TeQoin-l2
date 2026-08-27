#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const { ethers } = require('ethers');

dotenv.config({ path: path.join(__dirname, '..', '.env'), quiet: true });

function upsertEnv(key, value) {
  const envPath = path.join(__dirname, '..', '.env');
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  let found = false;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith(`${key}=`)) {
      lines[i] = `${key}=${value}`;
      found = true;
      break;
    }
  }
  if (!found) lines.push(`${key}=${value}`);
  fs.writeFileSync(envPath, lines.filter((line, idx, arr) => idx < arr.length - 1 || line !== '').join('\n') + '\n');
}

async function main() {
  const oracleAddress = process.env.L1_GAS_PRICE_ORACLE_ADDRESS;
  const artifact = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'out', 'L1GasPriceOracle.sol', 'L1GasPriceOracle.json'), 'utf8'));
  const provider = new ethers.JsonRpcProvider(process.env.L2_RPC_URL);
  const owner = new ethers.Wallet(process.env.SEQUENCER_PRIVATE_KEY, provider);
  const oracle = new ethers.Contract(oracleAddress, artifact.abi, owner);

  let updaterPrivateKey = process.env.L1_GAS_PRICE_ORACLE_UPDATER_PRIVATE_KEY;
  let updater;
  if (updaterPrivateKey) {
    updater = new ethers.Wallet(updaterPrivateKey, provider);
  } else {
    updater = ethers.Wallet.createRandom().connect(provider);
    updaterPrivateKey = updater.privateKey;
    upsertEnv('L1_GAS_PRICE_ORACLE_UPDATER_PRIVATE_KEY', updaterPrivateKey);
    upsertEnv('L1_GAS_PRICE_ORACLE_UPDATER_ADDRESS', updater.address);
  }

  const currentSequencer = await oracle.sequencer();
  const updaterBalance = await provider.getBalance(updater.address);
  const targetBalance = ethers.parseEther(process.env.L1_GAS_PRICE_ORACLE_UPDATER_TARGET_ETH || '1');
  const result = {
    oracleAddress,
    updater: updater.address,
    currentOracleSequencer: currentSequencer,
    funded: false,
    sequencerUpdated: false,
    fundingTx: null,
    setSequencerTx: null,
  };

  if (updaterBalance < targetBalance) {
    const amount = targetBalance - updaterBalance;
    const tx = await owner.sendTransaction({ to: updater.address, value: amount });
    result.fundingTx = tx.hash;
    await tx.wait(1);
    result.funded = true;
  }

  if (currentSequencer.toLowerCase() !== updater.address.toLowerCase()) {
    await oracle.setSequencer.staticCall(updater.address);
    const tx = await oracle.setSequencer(updater.address, { gasLimit: 80000n });
    result.setSequencerTx = tx.hash;
    await tx.wait(1);
    result.sequencerUpdated = true;
  }

  const finalBalance = await provider.getBalance(updater.address);
  result.finalUpdaterBalance = finalBalance.toString();
  result.finalOracleSequencer = await oracle.sequencer();
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
