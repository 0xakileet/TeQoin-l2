# TeQoin Security Review - Start Here

This server hosts the TeQoin testnet stack.

## Main project path

`/data/TeQoin`

Start with these files:

- `/data/TeQoin/README.md`
- `/data/TeQoin/PROJECT_STRUCTURE_MAP.md` - directory map

## Important source directories

- `/data/TeQoin/sequencer` - main sequencer service, scripts, config, and integrated Solidity contracts
- `/data/TeQoin/sequencer/src/contracts` - active Solidity contract source used by the service/build flow
- `/data/TeQoin/sequencer/src/contracts/diamond` - L1 Diamond, BridgeFacet, SequencerFacet, LibAppStorage, LibDiamond
- `/data/TeQoin/sequencer/src/contracts/fraudproof` - integrated fraud-proof foundation contracts
- `/data/TeQoin/sequencer/src/contracts/l2` - L2 bridge, fee oracle, faucet, staking, token contracts
- `/data/TeQoin/sequencer/src/contracts/abi` - exported frontend/backend ABIs
- `/data/TeQoin/sequencer/src/contracts/verification` - standard JSON source-verification inputs
- `/data/TeQoin/sequencer/src/contracts/deployments` - deployment manifests and network records
- `/data/TeQoin/sequencer/src/contracts/specifications` - Cannon, fraud-proof, and audit specifications
- `/data/TeQoin/sequencer/src/services` - sequencer runtime services: batch, deposits, withdrawals, DA, oracle, monitoring
- `/data/TeQoin/sequencer/src/scripts` - deployment, verification, maintenance, and operational scripts
- `/data/TeQoin/teqoin-core` - Rust native core crates: Merkle, batch codec, compression, crypto, FFI, L1 tx manager foundations
- `/data/TeQoin/l2-indexer` - TeQoin L2 indexer/API
- `/data/TeQoin/sepolia-indexer` - Sepolia/L1 indexer/API

## Fraud-proof / DA / migration directories

These are important for security review. They were not included in the first short list only to keep the quick-start small.

- `/data/TeQoin/fraudproof-evidence` - generated fraud-proof evidence samples, currently including a batch evidence JSON.
- `/data/TeQoin/batch-artifact-store` - local persisted batch artifacts and manifests. This is important for DA/blob/reconstruction review. It can be large.
- `/data/TeQoin/migrations` - older database migration files and migration notes. Active app-specific migrations may also exist inside each service repo.

Historical duplicate contract trees were checksummed and archived under
`/data/TeQoin/backups/contract-layout-cleanup-*`; they are not deployment inputs.

## Smart contract scope

Active contracts are mainly under:

`/data/TeQoin/sequencer/src/contracts`

Estimated active Solidity scope: about `5,629` LoC across `24` Solidity files.

Main groups:

- L1 Diamond core: Diamond, BridgeFacet, SequencerFacet, DiamondCutFacet, DiamondLoupeFacet, OwnershipFacet, LibAppStorage, LibDiamond
- Fraud-proof foundation: BondManager, ChallengePeriod, DisputeGame, FaultProofVM, SequencerFacetV3
- L2 contracts: L2BridgeV3, L1GasPriceOracle, TeqoinFaucet, ETHStaking, TEQToken

## Runtime services

Useful commands:

```bash
systemctl status teqoin-sequencer.service
systemctl status teqoin-l2-indexer.service
systemctl status teqoin-sepolia-indexer.service
systemctl status teqoin-event-gateway.service
systemctl status teqoin-fraudproof-overwatch.service
systemctl status teqoin-fraudproof-shadow-verifier.service
docker ps
```

## Public endpoints

- TeQoin RPC: `https://rpc.teqoin.io`
- TeQoin API: `https://api.teqoin.io/api/v1/status`
- Block explorer: `https://testnet-blockscan.teqoin.io`
- Sepolia RPC proxy: `https://sepoliarpc.teqoin.io`

## Ports to expect

Public-facing:

- `22/tcp` SSH
- `80/tcp`, `443/tcp` public proxy / HTTPS
- `3000/tcp`, `3001/tcp`, `3002/tcp`, `3020/tcp` Node services currently listening directly
- `8547/tcp`, `8548/tcp` Sepolia RPC/WS testnet node
- `9003/tcp+udp`, `9004/udp` Lighthouse beacon P2P
- `30313/tcp+udp` Sepolia geth P2P

Local-only / internal:

- `127.0.0.1:5432` PostgreSQL
- `127.0.0.1:6379` Redis
- `127.0.0.1:8545`, `127.0.0.1:8546`, `127.0.0.1:8552` L2 geth / auth paths
- `127.0.0.1:5053`, `127.0.0.1:5054`, `127.0.0.1:8553` beacon/geth internal APIs
