#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
require('dotenv').config({ quiet: true });

const OWNER_PRIVATE_KEY = process.env.OWNER_PRIVATE_KEY;
const L1_RPC_URL = process.env.L1_RPC_URL;
const L2_RPC_URL = process.env.L2_RPC_URL || 'http://127.0.0.1:8545';
const DIAMOND = process.env.L1_DIAMOND_ADDRESS;
const TREASURY = process.env.FRAUD_TREASURY || (OWNER_PRIVATE_KEY ? new ethers.Wallet(OWNER_PRIVATE_KEY).address : undefined);
const BOND_AMOUNT = ethers.parseEther(process.env.FRAUD_BOND_AMOUNT_ETH || '0.01');
const PROTOCOL_SHARE_BPS = BigInt(process.env.FRAUD_PROTOCOL_SHARE_BPS || '1000');
const RESPONSE_TIMEOUT = BigInt(process.env.FRAUD_RESPONSE_TIMEOUT_SECONDS || '3600');
const MAX_DISPUTES_PER_BATCH = BigInt(process.env.FRAUD_MAX_DISPUTES_PER_BATCH || '5');
const DEFENDER_STAKE_ETH = process.env.FRAUD_DEFENDER_STAKE_ETH || '0.02';

if (!OWNER_PRIVATE_KEY || !L1_RPC_URL || !DIAMOND) {
  throw new Error('Required env: OWNER_PRIVATE_KEY, L1_RPC_URL, L1_DIAMOND_ADDRESS');
}

const l1 = new ethers.JsonRpcProvider(L1_RPC_URL);
const l2 = new ethers.JsonRpcProvider(L2_RPC_URL);
const wallet = new ethers.Wallet(OWNER_PRIVATE_KEY, l1);

function readArtifact(candidates) {
  for (const p of candidates) {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  }
  throw new Error(`Artifact not found: ${candidates.join(', ')}`);
}

function seqArtifact(name) {
  return readArtifact([path.join(__dirname, '..', 'out', `${name}.sol`, `${name}.json`)]);
}

function fraudArtifact(name) {
  return readArtifact([
    path.join(__dirname, '..', '..', 'out', `${name}.sol`, `${name}.json`),
    path.join('/data/TeQoin/out', `${name}.sol`, `${name}.json`),
  ]);
}

function selectors(abi) {
  const iface = new ethers.Interface(abi);
  return [...new Set(iface.fragments.filter(f => f.type === 'function').map(f => iface.getFunction(f.format()).selector))];
}

async function feeOverrides(multiplier = 2n) {
  const fee = await l1.getFeeData();
  const overrides = {};
  if (fee.maxFeePerGas) overrides.maxFeePerGas = fee.maxFeePerGas * multiplier;
  if (fee.maxPriorityFeePerGas) overrides.maxPriorityFeePerGas = fee.maxPriorityFeePerGas * multiplier;
  return overrides;
}

async function deploy(name, art, args = []) {
  const factory = new ethers.ContractFactory(art.abi, art.bytecode.object || art.bytecode, wallet);
  const c = await factory.deploy(...args, await feeOverrides());
  console.log(`${name} deploy tx: ${c.deploymentTransaction().hash}`);
  await c.waitForDeployment();
  const address = await c.getAddress();
  console.log(`${name}: ${address}`);
  return new ethers.Contract(address, art.abi, wallet);
}

async function txWait(label, promise) {
  const tx = await promise;
  console.log(`${label} tx: ${tx.hash}`);
  const r = await tx.wait();
  console.log(`${label} confirmed block=${r.blockNumber} gas=${r.gasUsed.toString()}`);
  return r;
}

async function main() {
  console.log(`Owner signer: ${wallet.address}`);
  console.log(`Owner balance: ${ethers.formatEther(await l1.getBalance(wallet.address))} ETH`);
  console.log(`Diamond: ${DIAMOND}`);

  const diamondRead = new ethers.Contract(DIAMOND, [
    'function owner() view returns (address)',
    'function facetAddress(bytes4) view returns (address)',
    'function getLatestBatchNumber() view returns (uint256)',
    'function getLatestL2Block() view returns (uint256)',
    'function getActiveSequencers() view returns (address[])',
  ], l1);
  const owner = await diamondRead.owner();
  if (owner.toLowerCase() !== wallet.address.toLowerCase()) {
    throw new Error(`Signer ${wallet.address} is not diamond owner ${owner}`);
  }

  const latestBatchBefore = await diamondRead.getLatestBatchNumber();
  const latestL2BlockBefore = await diamondRead.getLatestL2Block();
  const activeSequencers = await diamondRead.getActiveSequencers();
  console.log(`Pre-cut latestBatch=${latestBatchBefore} latestL2Block=${latestL2BlockBefore}`);
  console.log(`Active sequencers=${activeSequencers.join(',')}`);

  const bridgeArt = seqArtifact('BridgeFacet');
  const sequencerArt = seqArtifact('SequencerFacet');
  const bridgeFacet = await deploy('BridgeFacet', bridgeArt);
  const sequencerFacet = await deploy('SequencerFacet', sequencerArt);

  const cutGroups = [];
  for (const facet of [
    { name: 'BridgeFacet', address: await bridgeFacet.getAddress(), abi: bridgeArt.abi },
    { name: 'SequencerFacet', address: await sequencerFacet.getAddress(), abi: sequencerArt.abi },
  ]) {
    const add = [];
    const replace = [];
    for (const selector of selectors(facet.abi)) {
      const current = await diamondRead.facetAddress(selector);
      if (current === ethers.ZeroAddress) add.push(selector);
      else if (current.toLowerCase() !== facet.address.toLowerCase()) replace.push(selector);
    }
    if (replace.length) cutGroups.push({ facetAddress: facet.address, action: 1, functionSelectors: replace });
    if (add.length) cutGroups.push({ facetAddress: facet.address, action: 0, functionSelectors: add });
    console.log(`${facet.name} selectors replace=${replace.length} add=${add.length}`);
  }

  const diamondCut = new ethers.Contract(
    DIAMOND,
    ['function diamondCut((address facetAddress,uint8 action,bytes4[] functionSelectors)[] _diamondCut,address _init,bytes _calldata) external'],
    wallet
  );
  if (cutGroups.length) {
    await diamondCut.diamondCut.staticCall(cutGroups, ethers.ZeroAddress, '0x');
    console.log('diamondCut static call passed');
    await txWait('diamondCut', diamondCut.diamondCut(cutGroups, ethers.ZeroAddress, '0x', await feeOverrides()));
  } else {
    console.log('diamondCut not needed');
  }

  const bondManager = await deploy('BondManager', fraudArtifact('BondManager'), [BOND_AMOUNT, TREASURY, PROTOCOL_SHARE_BPS]);
  const faultProofVM = await deploy('FaultProofVM', fraudArtifact('FaultProofVM'));
  const challengePeriod = await deploy('ChallengePeriod', fraudArtifact('ChallengePeriod'));
  const disputeGame = await deploy('DisputeGame', fraudArtifact('DisputeGame'), [
    await bondManager.getAddress(),
    await faultProofVM.getAddress(),
    DIAMOND,
    RESPONSE_TIMEOUT,
    MAX_DISPUTES_PER_BATCH,
  ]);

  await txWait('BondManager.setDisputeGame', bondManager.setDisputeGame(await disputeGame.getAddress(), await feeOverrides()));
  await txWait('FaultProofVM.setDisputeGame', faultProofVM.setDisputeGame(await disputeGame.getAddress(), await feeOverrides()));
  await txWait('ChallengePeriod.setAuthorizedContracts', challengePeriod.setAuthorizedContracts(DIAMOND, await disputeGame.getAddress(), await feeOverrides()));
  await txWait('DisputeGame.setChallengePeriod', disputeGame.setChallengePeriod(await challengePeriod.getAddress(), await feeOverrides()));

  const diamond = new ethers.Contract(DIAMOND, [
    'function setDisputeGame(address) external',
    'function setChallengePeriodOracle(address) external',
    'function anchorStateCommitment(uint256,uint256,bytes32) external',
    'function getStateCommitment(uint256) view returns (uint256,uint256,bytes32,bytes32,bytes32,bytes32,uint256,address,bool)',
    'function getDisputeGame() view returns (address)',
    'function getChallengePeriodOracle() view returns (address)',
    'function getLatestBatchNumber() view returns (uint256)',
    'function getLatestL2Block() view returns (uint256)',
  ], wallet);

  await txWait('Diamond.setDisputeGame', diamond.setDisputeGame(await disputeGame.getAddress(), await feeOverrides()));
  await txWait('Diamond.setChallengePeriodOracle', diamond.setChallengePeriodOracle(await challengePeriod.getAddress(), await feeOverrides()));

  const latestBatch = await diamond.getLatestBatchNumber();
  const latestL2Block = await diamond.getLatestL2Block();
  const raw = await l2.send('eth_getBlockByNumber', [ethers.toBeHex(latestL2Block), false]);
  if (!raw || !raw.stateRoot) throw new Error(`Missing L2 stateRoot for block ${latestL2Block}`);
  console.log(`Anchor latestBatch=${latestBatch} latestL2Block=${latestL2Block} postStateRoot=${raw.stateRoot}`);
  const existing = await diamond.getStateCommitment(latestBatch).catch(() => null);
  if (!existing || !existing[8]) {
    await txWait('Diamond.anchorStateCommitment', diamond.anchorStateCommitment(latestBatch, latestL2Block, raw.stateRoot, await feeOverrides()));
  } else {
    console.log('State commitment already anchored');
  }

  const stake = ethers.parseEther(DEFENDER_STAKE_ETH);
  for (const seq of activeSequencers) {
    await txWait(`BondManager.depositSequencerStake(${seq})`, bondManager.depositSequencerStake(seq, { value: stake, ...(await feeOverrides()) }));
  }

  const out = {
    deployedAt: new Date().toISOString(),
    diamond: DIAMOND,
    bridgeFacet: await bridgeFacet.getAddress(),
    sequencerFacet: await sequencerFacet.getAddress(),
    bondManager: await bondManager.getAddress(),
    faultProofVM: await faultProofVM.getAddress(),
    challengePeriod: await challengePeriod.getAddress(),
    disputeGame: await disputeGame.getAddress(),
    latestBatch: latestBatch.toString(),
    latestL2Block: latestL2Block.toString(),
    anchorPostStateRoot: raw.stateRoot,
    activeSequencers,
    bondAmountWei: BOND_AMOUNT.toString(),
    defenderStakeWei: stake.toString(),
  };
  const reportDir = path.join(__dirname, '..', 'src', 'contracts', 'deployments', 'sepolia');
  fs.mkdirSync(reportDir, { recursive: true });
  const report = path.join(
    reportDir,
    `fraudproof-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}.json`,
  );
  fs.writeFileSync(report, JSON.stringify(out, null, 2));
  console.log(`Deployment report: ${report}`);
  console.log(JSON.stringify(out, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
