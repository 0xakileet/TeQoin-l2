#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
require('dotenv').config();

const RPC_URL = process.env.L1_RPC_URL;
const DIAMOND = process.env.L1_DIAMOND_ADDRESS;
const OWNER_PRIVATE_KEY = process.env.OWNER_PRIVATE_KEY;

if (!RPC_URL || !DIAMOND || !OWNER_PRIVATE_KEY) {
  throw new Error('Required env: L1_RPC_URL, L1_DIAMOND_ADDRESS, OWNER_PRIVATE_KEY');
}

const provider = new ethers.JsonRpcProvider(RPC_URL);
const wallet = new ethers.Wallet(OWNER_PRIVATE_KEY, provider);

function artifact(contractFile, contractName) {
  const p = path.join(__dirname, '..', 'out', contractFile, `${contractName}.json`);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function functionSelectors(abi) {
  const iface = new ethers.Interface(abi);
  const selectors = [];
  for (const fragment of iface.fragments) {
    if (fragment.type !== 'function') continue;
    selectors.push(iface.getFunction(fragment.format()).selector);
  }
  return [...new Set(selectors)];
}

async function feeOverrides() {
  const fee = await provider.getFeeData();
  return {
    maxFeePerGas: fee.maxFeePerGas ? fee.maxFeePerGas * 2n : undefined,
    maxPriorityFeePerGas: fee.maxPriorityFeePerGas ? fee.maxPriorityFeePerGas * 2n : undefined,
  };
}

async function main() {
  const ownerIface = new ethers.Interface(['function owner() view returns (address)']);
  const currentOwner = ethers.AbiCoder.defaultAbiCoder().decode(
    ['address'],
    await provider.call({ to: DIAMOND, data: ownerIface.encodeFunctionData('owner') })
  )[0];

  if (currentOwner.toLowerCase() !== wallet.address.toLowerCase()) {
    throw new Error(`Signer ${wallet.address} is not diamond owner ${currentOwner}`);
  }

  const read = new ethers.Contract(DIAMOND, [
    'function facetAddress(bytes4) view returns (address)',
    'function getLatestBatchNumber() view returns (uint256)',
    'function getLatestL2Block() view returns (uint256)',
  ], provider);

  const latestBatchBefore = await read.getLatestBatchNumber();
  const latestL2BlockBefore = await read.getLatestL2Block();
  console.log(`Owner: ${wallet.address}`);
  console.log(`Diamond: ${DIAMOND}`);
  console.log(`Owner balance: ${ethers.formatEther(await provider.getBalance(wallet.address))} ETH`);
  console.log(`Pre-cut latestBatch=${latestBatchBefore} latestL2Block=${latestL2BlockBefore}`);

  const art = artifact('SequencerFacet.sol', 'SequencerFacet');
  const factory = new ethers.ContractFactory(art.abi, art.bytecode.object || art.bytecode, wallet);
  const facet = await factory.deploy(await feeOverrides());
  console.log(`SequencerFacet deploy tx: ${facet.deploymentTransaction().hash}`);
  await facet.waitForDeployment();
  const facetAddress = await facet.getAddress();
  console.log(`SequencerFacet: ${facetAddress}`);

  const selectors = functionSelectors(art.abi);
  const add = [];
  const replace = [];
  for (const selector of selectors) {
    const current = await read.facetAddress(selector);
    if (current === ethers.ZeroAddress) add.push(selector);
    else if (current.toLowerCase() !== facetAddress.toLowerCase()) replace.push(selector);
  }

  console.log(`Sequencer selectors replace=${replace.length} add=${add.length}`);
  const cutGroups = [];
  if (replace.length) cutGroups.push({ facetAddress, action: 1, functionSelectors: replace });
  if (add.length) cutGroups.push({ facetAddress, action: 0, functionSelectors: add });

  if (!cutGroups.length) {
    console.log('No diamond cut needed. New facet deployed but selectors already point to it or no selector changes.');
    return;
  }

  const diamondCut = new ethers.Contract(
    DIAMOND,
    ['function diamondCut((address facetAddress,uint8 action,bytes4[] functionSelectors)[] _diamondCut,address _init,bytes _calldata) external'],
    wallet
  );

  await diamondCut.diamondCut.staticCall(cutGroups, ethers.ZeroAddress, '0x');
  console.log('diamondCut static call passed');
  const tx = await diamondCut.diamondCut(cutGroups, ethers.ZeroAddress, '0x', await feeOverrides());
  console.log(`diamondCut tx: ${tx.hash}`);
  const receipt = await tx.wait(1);
  if (!receipt || receipt.status !== 1) throw new Error('diamondCut failed');
  console.log(`diamondCut confirmed block=${receipt.blockNumber} gasUsed=${receipt.gasUsed.toString()}`);

  const verify = new ethers.Contract(DIAMOND, [
    'function facetAddress(bytes4) view returns (address)',
    'function getLatestBatchNumber() view returns (uint256)',
    'function getLatestL2Block() view returns (uint256)',
    'function getBatchDACommitment(uint256 batchNumber) view returns (uint8 daMode, bytes32 daCommitment, bytes32 daDataHash, uint256 daByteSize)',
  ], provider);

  for (const selector of selectors) {
    const actual = await verify.facetAddress(selector);
    if (actual.toLowerCase() !== facetAddress.toLowerCase()) {
      throw new Error(`Selector ${selector} routed to ${actual}, expected ${facetAddress}`);
    }
  }

  const latestBatchAfter = await verify.getLatestBatchNumber();
  const latestL2BlockAfter = await verify.getLatestL2Block();
  console.log(`Post-cut latestBatch=${latestBatchAfter} latestL2Block=${latestL2BlockAfter}`);
  console.log('Sequencer selector verification passed');
  console.log(JSON.stringify({ facetAddress, diamondCutTx: tx.hash, latestBatchBefore: latestBatchBefore.toString(), latestBatchAfter: latestBatchAfter.toString(), latestL2BlockBefore: latestL2BlockBefore.toString(), latestL2BlockAfter: latestL2BlockAfter.toString() }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
