#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONTRACT_DIR="$ROOT_DIR/mainnet-contracts"
WORK_DIR="${TEQOIN_BLOB_REHEARSAL_DIR:-$(mktemp -d /tmp/teqoin-blob-rehearsal.XXXXXX)}"
GETH_BINARY="${TEQOIN_ETHEREUM_GETH_BINARY:-/tmp/teqoin-ethereum-geth-stable}"
L1_CHAIN_ID=1337
L1_PORT="${TEQOIN_BLOB_REHEARSAL_L1_PORT:-19645}"
L2_PORT="${TEQOIN_BLOB_REHEARSAL_L2_PORT:-19655}"
L1_RPC="http://127.0.0.1:${L1_PORT}"
L2_RPC="http://127.0.0.1:${L2_PORT}"
L1_CONFIG="$WORK_DIR/geth-l1-account.json"
L2_CONFIG="$WORK_DIR/anvil-l2.json"
L1_LOG="$WORK_DIR/geth-l1.log"
L2_LOG="$WORK_DIR/anvil-l2.log"
L1_PID=""
L2_PID=""

cleanup_processes() {
  for pid in "$L1_PID" "$L2_PID"; do
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid"
      wait "$pid" 2>/dev/null || true
    fi
  done
}
trap cleanup_processes EXIT INT TERM

if command -v ss >/dev/null 2>&1; then
  if ss -ltn | grep -Eq ":(${L1_PORT}|${L2_PORT})[[:space:]]"; then
    echo "Blob rehearsal port is already in use" >&2
    exit 1
  fi
fi
mkdir -p "$WORK_DIR"
chmod 700 "$WORK_DIR"

start_anvil() {
  local port="$1"
  local chain_id="$2"
  local hardfork="$3"
  local config="$4"
  local log="$5"
  anvil \
    --port "$port" \
    --chain-id "$chain_id" \
    --hardfork "$hardfork" \
    --accounts 2 \
    --balance 10000 \
    --mnemonic-random \
    --config-out "$config" \
    --silent \
    > "$log" 2>&1 &
  echo $!
}

start_geth_l1() {
  "$GETH_BINARY" \
    --datadir "$WORK_DIR/geth-l1-data" \
    --dev \
    --dev.period 0 \
    --dev.gaslimit 30000000 \
    --http \
    --http.addr 127.0.0.1 \
    --http.port "$L1_PORT" \
    --http.api eth,net,web3 \
    --http.vhosts localhost,127.0.0.1 \
    --ipcdisable \
    --nodiscover \
    --maxpeers 0 \
    > "$L1_LOG" 2>&1 &
  echo $!
}

wait_rpc() {
  local url="$1"
  local pid="$2"
  local log="$3"
  for _ in $(seq 1 100); do
    if curl -fsS -H 'content-type: application/json' \
      --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' \
      "$url" >/dev/null 2>&1; then
      return
    fi
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "Isolated node exited during startup" >&2
      tail -100 "$log" >&2
      exit 1
    fi
    sleep 0.1
  done
  echo "Timed out waiting for isolated node at $url" >&2
  exit 1
}

json_value() {
  local file="$1"
  local expression="$2"
  node -e "const d=require(process.argv[1]); const v=${expression}; if(v===undefined||v===null) process.exit(2); console.log(v)" "$file"
}

rpc_to_file() {
  local url="$1"
  local method="$2"
  local params="$3"
  local output="$4"
  curl -fsS -H 'content-type: application/json' \
    --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"${method}\",\"params\":${params}}" \
    "$url" > "$output"
  node -e 'const d=require(process.argv[1]); if(d.error){console.error(JSON.stringify(d.error));process.exit(1)}' "$output"
}

mine_to() {
  local url="$1"
  local target="$2"
  local current
  current="$(cast block-number --rpc-url "$url")"
  if (( current > target )); then
    echo "Chain head $current already exceeds target $target" >&2
    exit 1
  fi
  if (( current < target )); then
    local count=$((target - current))
    local quantity
    printf -v quantity '0x%x' "$count"
    rpc_to_file "$url" anvil_mine "[\"$quantity\"]" "$WORK_DIR/mine-${target}.json"
  fi
  [[ "$(cast block-number --rpc-url "$url")" == "$target" ]]
}

echo "[1/10] Starting consensus-faithful Geth L1 and isolated Cancun L2 chains"
if [[ ! -x "$GETH_BINARY" ]]; then
  echo "Current Ethereum Geth is required; set TEQOIN_ETHEREUM_GETH_BINARY" >&2
  exit 1
fi
GETH_VERSION="$($GETH_BINARY version | awk '/^Version:/{print $2}')"
node -e '
  const [major, minor] = process.argv[1].split(/[.-]/).map(Number);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || major < 1 || (major === 1 && minor < 15)) process.exit(1);
' "$GETH_VERSION" || {
  echo "Geth >= 1.15 is required for the isolated Cancun Blob rehearsal" >&2
  exit 1
}
node - <<'NODE' "$L1_CONFIG"
const fs = require('fs');
const { Wallet } = require('ethers');
const wallet = Wallet.createRandom();
fs.writeFileSync(process.argv[2], JSON.stringify({
  privateKey: wallet.privateKey,
  address: wallet.address,
}) + '\n', { mode: 0o600 });
NODE
L1_PRIVATE_KEY="$(json_value "$L1_CONFIG" 'd.privateKey')"
L1_DEPLOYER="$(json_value "$L1_CONFIG" 'd.address')"
printf '%s\n' "${L1_PRIVATE_KEY#0x}" > "$WORK_DIR/geth-l1-import.key"
printf '\n' > "$WORK_DIR/geth-l1-import.password"
chmod 600 "$WORK_DIR/geth-l1-import.key" "$WORK_DIR/geth-l1-import.password"
"$GETH_BINARY" account import \
  --datadir "$WORK_DIR/geth-l1-data" \
  --password "$WORK_DIR/geth-l1-import.password" \
  "$WORK_DIR/geth-l1-import.key" \
  > "$WORK_DIR/geth-l1-import.log" 2>&1
L1_PID="$(start_geth_l1)"
L2_PID="$(start_anvil "$L2_PORT" 420377 cancun "$L2_CONFIG" "$L2_LOG")"
wait_rpc "$L1_RPC" "$L1_PID" "$L1_LOG"
wait_rpc "$L2_RPC" "$L2_PID" "$L2_LOG"
for _ in $(seq 1 50); do [[ -s "$L2_CONFIG" ]] && break; sleep 0.1; done

L2_PRIVATE_KEY="$(json_value "$L2_CONFIG" 'd.private_keys[0]')"
L2_DEPLOYER="$(json_value "$L2_CONFIG" 'd.available_accounts[0]')"
chmod 600 "$L1_CONFIG" "$L2_CONFIG"
: > "$L1_CONFIG"
: > "$L2_CONFIG"
: > "$WORK_DIR/geth-l1-import.key"
: > "$WORK_DIR/geth-l1-import.password"
if [[ "$(cast chain-id --rpc-url "$L1_RPC")" != "$L1_CHAIN_ID" ]]; then
  echo "Geth developer chain ID mismatch" >&2
  exit 1
fi

PREDICTED_DIAMOND="$(cast compute-address "$L1_DEPLOYER" --nonce 18 | awk '{print $3}')"
L2_MANIFEST_REL="deployments/local-rehearsal-l2-$$.json"
L1_MANIFEST_REL="deployments/local-rehearsal-l1-$$.json"
L2_MANIFEST="$CONTRACT_DIR/$L2_MANIFEST_REL"
L1_MANIFEST="$CONTRACT_DIR/$L1_MANIFEST_REL"

echo "[2/10] Deploying fresh L2 system contracts with the fixed system depositor"
(
  cd "$CONTRACT_DIR"
  CANDIDATE_DEPLOYER_PRIVATE_KEY="$L2_PRIVATE_KEY" \
  EXPECTED_L2_CHAIN_ID=420377 \
  CANDIDATE_L1_CHAIN_ID="$L1_CHAIN_ID" \
  CANDIDATE_L1_DIAMOND="$PREDICTED_DIAMOND" \
  ACTIVE_TESTNET_L1_DIAMOND=0x000000000000000000000000000000000000dEaD \
  ACTIVE_TESTNET_L2_BRIDGE=0x000000000000000000000000000000000000dEaD \
  CANDIDATE_L2_MANIFEST="$L2_MANIFEST_REL" \
  forge script script/DeployIsolatedL2.s.sol:DeployIsolatedL2 --rpc-url "$L2_RPC" --broadcast --non-interactive \
    > "$WORK_DIR/deploy-l2.log"
)
L2_BRIDGE="$(json_value "$L2_MANIFEST" 'd.l2Bridge')"
L2_FACTORY="$(json_value "$L2_MANIFEST" 'd.l2TokenFactory')"
L2_MESSAGE_PASSER="$(json_value "$L2_MANIFEST" 'd.l2MessagePasser')"
SYSTEM_DEPOSITOR="$(cast call "$L2_BRIDGE" 'DEPOSIT_PROCESSOR()(address)' --rpc-url "$L2_RPC")"
if [[ "${SYSTEM_DEPOSITOR,,}" != "0xdeaddeaddeaddeaddeaddeaddeaddeaddead0001" ]]; then
  echo "Fresh L2 bridge does not use the fixed system depositor" >&2
  exit 1
fi

echo "[3/10] Producing the terminal L2 checkpoint at block 99"
mine_to "$L2_RPC" 99
cast block 99 --json --rpc-url "$L2_RPC" > "$WORK_DIR/l2-terminal.json"
rpc_to_file "$L2_RPC" eth_getProof "[\"$L2_MESSAGE_PASSER\",[],\"0x63\"]" "$WORK_DIR/message-passer-proof.json"
TERMINAL_HASH="$(json_value "$WORK_DIR/l2-terminal.json" 'd.hash')"
TERMINAL_STATE_ROOT="$(json_value "$WORK_DIR/l2-terminal.json" 'd.stateRoot')"
MESSAGE_PASSER_ROOT="$(json_value "$WORK_DIR/message-passer-proof.json" 'd.result.storageHash')"
CHECKPOINT_HASH="$(cast keccak "local-candidate-checkpoint-$TERMINAL_HASH")"

echo "[4/10] Deploying fresh L1 settlement anchored to block 99"
(
  cd "$CONTRACT_DIR"
  CANDIDATE_DEPLOYER_PRIVATE_KEY="$L1_PRIVATE_KEY" \
  EXPECTED_L1_CHAIN_ID="$L1_CHAIN_ID" \
  CANDIDATE_L2_CHAIN_ID=420377 \
  CANDIDATE_L2_BRIDGE="$L2_BRIDGE" \
  CANDIDATE_L2_TOKEN_FACTORY="$L2_FACTORY" \
  CANDIDATE_L2_MESSAGE_PASSER="$L2_MESSAGE_PASSER" \
  ACTIVE_TESTNET_L1_DIAMOND=0x000000000000000000000000000000000000dEaD \
  ACTIVE_TESTNET_L2_BRIDGE=0x000000000000000000000000000000000000dEaD \
  CANDIDATE_PROPOSER="$L1_DEPLOYER" \
  CANDIDATE_GENESIS_L2_BLOCK=99 \
  CANDIDATE_GENESIS_ROOT="$TERMINAL_STATE_ROOT" \
  CANDIDATE_GENESIS_L2_BLOCK_HASH="$TERMINAL_HASH" \
  CANDIDATE_GENESIS_MESSAGE_PASSER_ROOT="$MESSAGE_PASSER_ROOT" \
  CANDIDATE_CHECKPOINT_MANIFEST_HASH="$CHECKPOINT_HASH" \
  CANDIDATE_EPOCH_ID=isolated-v5-v3-blob \
  CANDIDATE_BLOCKS_PER_BATCH=1 \
  CANDIDATE_L1_MANIFEST="$L1_MANIFEST_REL" \
  forge script script/DeployIsolatedL1.s.sol:DeployIsolatedL1 --rpc-url "$L1_RPC" --broadcast --non-interactive \
    > "$WORK_DIR/deploy-l1.log"
)
L1_DIAMOND="$(json_value "$L1_MANIFEST" 'd.diamond')"
SYSTEM_CONFIG="$(json_value "$L1_MANIFEST" 'd.systemConfig')"
if [[ "${L1_DIAMOND,,}" != "${PREDICTED_DIAMOND,,}" ]]; then
  echo "Deployed Diamond does not match precommitted address" >&2
  exit 1
fi

echo "[5/10] Producing a real EIP-2718 user transaction and receipt at L2 block 100"
cast send 0x000000000000000000000000000000000000bEEF \
  --value 1wei \
  --private-key "$L2_PRIVATE_KEY" \
  --rpc-url "$L2_RPC" \
  > "$WORK_DIR/l2-user-transaction.txt"
if [[ "$(cast block-number --rpc-url "$L2_RPC")" != "100" ]]; then
  echo "User transaction was not included at L2 block 100" >&2
  exit 1
fi

echo "[6/10] Building Codec V3 + Header V5 + zstd + KZG from canonical RPC data"
export ISOLATED_L1_RPC_URL="$L1_RPC"
export ISOLATED_L2_RPC_URL="$L2_RPC"
export ISOLATED_EXPECTED_L1_CHAIN_ID="$L1_CHAIN_ID"
export ISOLATED_L1_PRIVATE_KEY="$L1_PRIVATE_KEY"
export CANDIDATE_L1_DIAMOND="$L1_DIAMOND"
export CANDIDATE_SYSTEM_CONFIG="$SYSTEM_CONFIG"
export CANDIDATE_L2_BRIDGE="$L2_BRIDGE"
export CANDIDATE_L2_MESSAGE_PASSER="$L2_MESSAGE_PASSER"
export CANDIDATE_ARTIFACT_L2_BLOCK=100
export ISOLATED_CANDIDATE_ARTIFACT_OUTPUT="$WORK_DIR/candidate-v5-blob-artifact.json"
export ISOLATED_L1_EVIDENCE_OUTPUT="$WORK_DIR/l1-first-evidence.json"

echo "[7/10] Sending one real type-3 Blob batch to the candidate settlement"
(
  cd "$ROOT_DIR"
  npx ts-node src/scripts/test-isolated-candidate-blob-batch.ts
)

echo "[8/10] Verifying local artifact integrity"
node -e '
  const fs=require("fs"),{keccak256}=require("ethers");
  const p=process.argv[1], d=JSON.parse(fs.readFileSync(p));
  const codec=Buffer.from(d.codec.dataBase64,"base64");
  const compressed=Buffer.from(d.compression.dataBase64,"base64");
  if(keccak256(codec).toLowerCase()!==d.codec.hash.toLowerCase()) throw Error("codec hash mismatch");
  if(keccak256(compressed).toLowerCase()!==d.compression.hash.toLowerCase()) throw Error("compression hash mismatch");
' "$WORK_DIR/candidate-v5-blob-artifact.json"

echo "[9/10] Reconstructing and verifying from L1 execution + Beacon-shaped data"
if [[ ! -x "$ROOT_DIR/tools/l1-v5-verifier/target/release/teqoin-l1-v5-verifier" ]]; then
  cargo build --release --locked --manifest-path "$ROOT_DIR/tools/l1-v5-verifier/Cargo.toml"
fi
TEQOIN_L1_V5_VERIFIER_BIN="$ROOT_DIR/tools/l1-v5-verifier/target/release/teqoin-l1-v5-verifier" \
  npx ts-node "$ROOT_DIR/src/scripts/test-isolated-candidate-l1-first-verifier.ts"

echo "[10/10] Recording sanitized rehearsal manifest"
node - <<'NODE' "$WORK_DIR" "$L1_DEPLOYER" "$L2_DEPLOYER" "$L1_DIAMOND" "$SYSTEM_CONFIG" "$L2_BRIDGE" "$L2_MESSAGE_PASSER" "$TERMINAL_HASH" "$TERMINAL_STATE_ROOT" "$MESSAGE_PASSER_ROOT"
const fs = require('fs');
const [workDir, l1Deployer, l2Deployer, diamond, systemConfig, l2Bridge, messagePasser, terminalHash, stateRoot, messagePasserRoot] = process.argv.slice(2);
const artifact = JSON.parse(fs.readFileSync(`${workDir}/candidate-v5-blob-artifact.json`));
fs.writeFileSync(`${workDir}/rehearsal-summary.json`, JSON.stringify({
  schema: 'teqoin.testnetHardforkBlobRehearsal.v1',
  status: 'passed-isolated-only',
  l1Deployer,
  l2Deployer,
  diamond,
  systemConfig,
  l2Bridge,
  messagePasser,
  terminalBlock: '99',
  terminalHash,
  terminalStateRoot: stateRoot,
  messagePasserStorageRoot: messagePasserRoot,
  blobTransactionHash: artifact.l1TransactionHash,
  headerHash: artifact.header.headerHash,
  codecHash: artifact.codec.hash,
  compressedHash: artifact.compression.hash,
  blobVersionedHashes: artifact.blobVersionedHashes,
}, null, 2) + '\n', { mode: 0o644 });
NODE

cleanup_processes
L1_PID=""
L2_PID=""
unset L1_PRIVATE_KEY L2_PRIVATE_KEY ISOLATED_L1_PRIVATE_KEY
echo "Candidate Blob rehearsal passed. Sanitized artifacts retained at: $WORK_DIR"
