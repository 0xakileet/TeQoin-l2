#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const { ethers } = require('ethers');

dotenv.config({ path: path.join(__dirname, '..', '.env') });

async function main() {
  const rpcUrl = process.env.L2_RPC_URL;
  const privateKey = process.env.SEQUENCER_PRIVATE_KEY;
  const sequencer = process.env.SEQUENCER_ADDRESS;
  const owner = process.env.L1_GAS_PRICE_ORACLE_OWNER || sequencer;
  const scalar = BigInt(process.env.L1_GAS_PRICE_ORACLE_INITIAL_SCALAR || '1100000');
  const compressionRatio = BigInt(process.env.L1_GAS_PRICE_ORACLE_INITIAL_COMPRESSION_RATIO || '500000');

  if (!rpcUrl || !privateKey || !sequencer) {
    throw new Error('Missing L2_RPC_URL, SEQUENCER_PRIVATE_KEY, or SEQUENCER_ADDRESS');
  }

  const artifactPath = path.join(__dirname, '..', 'out', 'L1GasPriceOracle.sol', 'L1GasPriceOracle.json');
  const artifact = JSON.parse(fs.readFileSync(artifactPath, 'utf8'));
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const wallet = new ethers.Wallet(privateKey, provider);
  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode.object, wallet);

  const network = await provider.getNetwork();
  const balance = await provider.getBalance(wallet.address);
  console.log(JSON.stringify({
    action: 'deploy:start',
    chainId: network.chainId.toString(),
    deployer: wallet.address,
    balance: balance.toString(),
    owner,
    sequencer,
    scalar: scalar.toString(),
    compressionRatio: compressionRatio.toString(),
  }));

  const contract = await factory.deploy(owner, sequencer, scalar, compressionRatio);
  console.log(JSON.stringify({ action: 'deploy:sent', address: await contract.getAddress(), txHash: contract.deploymentTransaction().hash }));

  const receipt = await contract.deploymentTransaction().wait(2);
  console.log(JSON.stringify({
    action: 'deploy:confirmed',
    address: await contract.getAddress(),
    txHash: receipt.hash,
    blockNumber: receipt.blockNumber,
    gasUsed: receipt.gasUsed.toString(),
    status: receipt.status,
  }));

  const deployed = new ethers.Contract(await contract.getAddress(), artifact.abi, provider);
  const data = await deployed.getOracleData();
  console.log(JSON.stringify({
    action: 'deploy:verified',
    address: await contract.getAddress(),
    owner: await deployed.owner(),
    sequencer: await deployed.sequencer(),
    oracleData: data.map((v) => typeof v === 'bigint' ? v.toString() : v),
  }));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
