import * as dotenv from 'dotenv';
import { ethers } from 'ethers';

dotenv.config();

const SEQUENCER_DA_ABI = [
  'function submitStateBatchWithCalldata(uint256 batchNumber,uint256 l2StartBlock,uint256 l2EndBlock,bytes32 preStateRoot,bytes32 postStateRoot,bytes32 transactionsRoot,bytes32 withdrawalsRoot,bytes batchData)',
  'function getBatchDACommitment(uint256 batchNumber) external view returns (uint8 daMode, bytes32 daCommitment, bytes32 daDataHash, uint256 daByteSize)',
  'function getStateCommitmentV2(uint256 batchNumber) external view returns (uint256 l2StartBlock,uint256 l2EndBlock,bytes32 preStateRoot,bytes32 postStateRoot,bytes32 transactionsRoot,bytes32 withdrawalsRoot,uint256 timestamp,address sequencer,bool exists,uint8 daMode,bytes32 daCommitment,bytes32 daDataHash,uint256 daByteSize)',
];

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function arg(name: string): string | null {
  const prefix = `${name}=`;
  return process.argv.slice(2).find((entry) => entry.startsWith(prefix))?.slice(prefix.length) || null;
}

async function main(): Promise<void> {
  const txHash = arg('--tx');
  if (!txHash) throw new Error('Usage: npm run fraudproof:verify-l1-da -- --tx=0x...');

  const l1Provider = new ethers.JsonRpcProvider(requireEnv('L1_RPC_URL'));
  const diamondAddress = requireEnv('L1_DIAMOND_ADDRESS');
  const iface = new ethers.Interface(SEQUENCER_DA_ABI);
  const tx = await l1Provider.getTransaction(txHash);
  if (!tx) throw new Error(`L1 transaction not found: ${txHash}`);
  if (tx.to?.toLowerCase() !== diamondAddress.toLowerCase()) {
    throw new Error(`Transaction target mismatch: tx.to=${tx.to} diamond=${diamondAddress}`);
  }

  const parsed = iface.parseTransaction({ data: tx.data, value: tx.value });
  if (!parsed || parsed.name !== 'submitStateBatchWithCalldata') {
    throw new Error(`Transaction is not submitStateBatchWithCalldata; decoded=${parsed?.name || 'unknown'}`);
  }

  const batchNumber = parsed.args[0] as bigint;
  const batchData = ethers.getBytes(parsed.args[7]);
  const batchDataHash = ethers.keccak256(batchData).toLowerCase();

  const sequencerFacet = new ethers.Contract(diamondAddress, SEQUENCER_DA_ABI, l1Provider);
  const [daMode, daCommitment, daDataHash, daByteSize] = await sequencerFacet.getBatchDACommitment(batchNumber) as [bigint, string, string, bigint];

  const report = {
    ok: Number(daMode) === 1
      && daCommitment.toLowerCase() === batchDataHash
      && daDataHash.toLowerCase() === batchDataHash
      && Number(daByteSize) === batchData.length,
    txHash,
    batchNumber: batchNumber.toString(),
    daMode: daMode.toString(),
    batchDataHash,
    l1DaCommitment: daCommitment.toLowerCase(),
    l1DaDataHash: daDataHash.toLowerCase(),
    l1DaByteSize: daByteSize.toString(),
    calldataBatchBytes: batchData.length,
    l2StartBlock: parsed.args[1].toString(),
    l2EndBlock: parsed.args[2].toString(),
    note: 'Reconstructed canonical batch bytes from Ethereum L1 calldata transaction input.',
  };

  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 2;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
