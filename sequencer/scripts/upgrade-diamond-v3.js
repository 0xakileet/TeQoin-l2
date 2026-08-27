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

async function deployFacet(contractFile, contractName, overrides) {
  const art = artifact(contractFile, contractName);
  const factory = new ethers.ContractFactory(art.abi, art.bytecode.object || art.bytecode, wallet);
  const contract = await factory.deploy(overrides);
  console.log(`${contractName} deploy tx: ${contract.deploymentTransaction().hash}`);
  await contract.waitForDeployment();
  const address = await contract.getAddress();
  console.log(`${contractName}: ${address}`);
  return { address, abi: art.abi, selectors: functionSelectors(art.abi) };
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

  const fee = await provider.getFeeData();
  const overrides = {
    maxFeePerGas: fee.maxFeePerGas ? fee.maxFeePerGas * 2n : undefined,
    maxPriorityFeePerGas: fee.maxPriorityFeePerGas ? fee.maxPriorityFeePerGas * 2n : undefined,
  };
  Object.keys(overrides).forEach(k => overrides[k] === undefined && delete overrides[k]);

  console.log(`Owner: ${wallet.address}`);
  console.log(`Diamond: ${DIAMOND}`);
  console.log(`Balance: ${ethers.formatEther(await provider.getBalance(wallet.address))} ETH`);

  const bridge = await deployFacet('BridgeFacet.sol', 'BridgeFacet', overrides);
  const sequencer = await deployFacet('SequencerFacet.sol', 'SequencerFacet', overrides);

  const loupe = new ethers.Contract(DIAMOND, ['function facetAddress(bytes4) view returns (address)'], provider);
  const cutGroups = [];
  for (const facet of [bridge, sequencer]) {
    const add = [];
    const replace = [];
    for (const selector of facet.selectors) {
      const currentFacet = await loupe.facetAddress(selector);
      if (currentFacet === ethers.ZeroAddress) {
        add.push(selector);
      } else if (currentFacet.toLowerCase() !== facet.address.toLowerCase()) {
        replace.push(selector);
      }
    }
    if (replace.length) cutGroups.push({ facetAddress: facet.address, action: 1, functionSelectors: replace });
    if (add.length) cutGroups.push({ facetAddress: facet.address, action: 0, functionSelectors: add });
    console.log(`${facet.address} selectors: replace=${replace.length} add=${add.length}`);
  }

  if (!cutGroups.length) {
    console.log('No diamond cut needed.');
    return;
  }

  const diamondCut = new ethers.Contract(
    DIAMOND,
    ['function diamondCut((address facetAddress,uint8 action,bytes4[] functionSelectors)[] _diamondCut,address _init,bytes _calldata) external'],
    wallet
  );

  await diamondCut.diamondCut.staticCall(cutGroups, ethers.ZeroAddress, '0x');
  console.log('diamondCut static call passed');

  const tx = await diamondCut.diamondCut(cutGroups, ethers.ZeroAddress, '0x', overrides);
  console.log(`diamondCut tx: ${tx.hash}`);
  const receipt = await tx.wait();
  console.log(`diamondCut confirmed in block ${receipt.blockNumber}, gasUsed=${receipt.gasUsed.toString()}`);

  const verifyLoupe = new ethers.Contract(DIAMOND, ['function facetAddress(bytes4) view returns (address)'], provider);
  for (const selector of bridge.selectors) {
    const actual = await verifyLoupe.facetAddress(selector);
    if (actual.toLowerCase() !== bridge.address.toLowerCase()) throw new Error(`Bridge selector ${selector} routed to ${actual}`);
  }
  for (const selector of sequencer.selectors) {
    const actual = await verifyLoupe.facetAddress(selector);
    if (actual.toLowerCase() !== sequencer.address.toLowerCase()) throw new Error(`Sequencer selector ${selector} routed to ${actual}`);
  }
  console.log('Selector verification passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
