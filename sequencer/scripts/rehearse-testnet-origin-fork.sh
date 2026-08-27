#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GETH_SOURCE="${TEQOIN_GETH_SOURCE:-$(cd "$ROOT_DIR/../teqoin-geth" && pwd)}"
WORK_DIR="${TEQOIN_HARDFORK_REHEARSAL_DIR:-$(mktemp -d /tmp/teqoin-hardfork-rehearsal.XXXXXX)}"
GETH_BINARY="$WORK_DIR/teqoin-geth"
DATA_DIR="$WORK_DIR/data"
SNAPSHOT_DIR="$WORK_DIR/pre-fork-n-minus-one-snapshot"
ROLLBACK_DATA_DIR="$WORK_DIR/rollback-data"
GENESIS="$WORK_DIR/genesis.json"
JWT_SECRET="$WORK_DIR/jwt.hex"
GETH_CONFIG="$WORK_DIR/geth-isolated.toml"
PUBLIC_PORT="${TEQOIN_REHEARSAL_HTTP_PORT:-19545}"
ENGINE_PORT="${TEQOIN_REHEARSAL_ENGINE_PORT:-19552}"
LOG_FILE="$WORK_DIR/geth.log"
PID=""

cleanup_process() {
  if [[ -n "$PID" ]] && kill -0 "$PID" 2>/dev/null; then
    kill "$PID"
    wait "$PID" 2>/dev/null || true
  fi
}
trap cleanup_process EXIT INT TERM

if [[ ! -x /usr/local/go/bin/go ]]; then
  echo "Go toolchain not found at /usr/local/go/bin/go" >&2
  exit 1
fi
if [[ ! -f "$GETH_SOURCE/go.mod" ]]; then
  echo "TeQoin Geth source not found at $GETH_SOURCE" >&2
  exit 1
fi
if command -v ss >/dev/null 2>&1; then
  if ss -ltn | grep -Eq ":(${PUBLIC_PORT}|${ENGINE_PORT})[[:space:]]"; then
    echo "Rehearsal port is already in use" >&2
    exit 1
  fi
fi

mkdir -p "$DATA_DIR"
printf '%064d\n' 11 > "$JWT_SECRET"
chmod 600 "$JWT_SECRET"
cat > "$GETH_CONFIG" <<'TOML'
[Node.P2P]
MaxPeers = 0
NoDiscovery = true
DiscoveryV4 = false
DiscoveryV5 = false
BootstrapNodes = []
BootstrapNodesV5 = []
StaticNodes = []
TrustedNodes = []
ListenAddr = ""
DiscAddr = ""
NoDial = true
TOML
cat > "$GENESIS" <<'JSON'
{
  "config": {
    "chainId": 420377,
    "homesteadBlock": 0,
    "eip150Block": 0,
    "eip155Block": 0,
    "eip158Block": 0,
    "byzantiumBlock": 0,
    "constantinopleBlock": 0,
    "petersburgBlock": 0,
    "istanbulBlock": 0,
    "berlinBlock": 0,
    "londonBlock": 0,
    "terminalTotalDifficulty": 0,
    "terminalTotalDifficultyPassed": true,
    "shanghaiTime": 0,
    "cancunTime": 2,
    "teqoinL1OriginBlock": 2
  },
  "nonce": "0x0",
  "timestamp": "0x0",
  "extraData": "0x",
  "gasLimit": "0x1c9c380",
  "difficulty": "0x0",
  "mixHash": "0x0000000000000000000000000000000000000000000000000000000000000000",
  "coinbase": "0x0000000000000000000000000000000000000000",
  "alloc": {
    "0x42000000000000000000000000000000000000fe": {
      "balance": "0x0",
      "nonce": "0x1"
    }
  },
  "baseFeePerGas": "0x7"
}
JSON

echo "[1/9] Building isolated TeQoin Geth candidate"
(
  cd "$GETH_SOURCE"
  GOTOOLCHAIN=local /usr/local/go/bin/go build -trimpath -o "$GETH_BINARY" ./cmd/geth
)
sha256sum "$GETH_BINARY" | tee "$WORK_DIR/geth.sha256"

echo "[2/9] Initializing isolated datadir"
"$GETH_BINARY" init --datadir "$DATA_DIR" "$GENESIS" > "$WORK_DIR/geth-init.log" 2>&1

start_geth() {
  local datadir="${1:-$DATA_DIR}"
  "$GETH_BINARY" \
    --config "$GETH_CONFIG" \
    --datadir "$datadir" \
    --networkid 420377 \
    --http --http.addr 127.0.0.1 --http.port "$PUBLIC_PORT" --http.api eth,net,web3 \
    --http.vhosts localhost,127.0.0.1 \
    --authrpc.addr 127.0.0.1 --authrpc.port "$ENGINE_PORT" \
    --authrpc.jwtsecret "$JWT_SECRET" --authrpc.vhosts localhost,127.0.0.1 \
    --ipcdisable --nodiscover --maxpeers 0 --nat none --syncmode full --verbosity 3 \
    > "$LOG_FILE" 2>&1 &
  PID=$!
  for _ in $(seq 1 100); do
    if curl -fsS -H 'content-type: application/json' \
      --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' \
      "http://127.0.0.1:${PUBLIC_PORT}" >/dev/null 2>&1; then
      return
    fi
    if ! kill -0 "$PID" 2>/dev/null; then
      echo "Isolated Geth exited during startup" >&2
      tail -100 "$LOG_FILE" >&2
      exit 1
    fi
    sleep 0.1
  done
  echo "Timed out waiting for isolated Geth" >&2
  exit 1
}

echo "[3/9] Starting isolated execution client"
start_geth

export ISOLATED_L2_RPC_URL="http://127.0.0.1:${PUBLIC_PORT}"
export ISOLATED_ENGINE_RPC_URL="http://127.0.0.1:${ENGINE_PORT}"
export ISOLATED_JWT_SECRET_PATH="$JWT_SECRET"

echo "[4/9] Producing and validating the exact pre-fork N-1 head"
(
  cd "$ROOT_DIR"
  npx ts-node src/scripts/test-isolated-l1-origin-engine.ts --prepare-prefork
)

echo "[5/9] Taking a cold rollback snapshot at N-1"
cleanup_process
PID=""
cp -a "$DATA_DIR" "$SNAPSHOT_DIR"

echo "[6/9] Restarting active state and exercising activation, deposit, forced call, and replay protection"
start_geth "$DATA_DIR"
(
  cd "$ROOT_DIR"
  npx ts-node src/scripts/test-isolated-l1-origin-engine.ts --execute-postfork
)

echo "[7/9] Restarting the post-fork client against the same datadir"
cleanup_process
PID=""
start_geth "$DATA_DIR"

echo "[8/9] Verifying post-fork state survives restart"
(
  cd "$ROOT_DIR"
  npx ts-node src/scripts/test-isolated-l1-origin-engine.ts --verify-restart
)

cleanup_process
PID=""
cp -a "$SNAPSHOT_DIR" "$ROLLBACK_DATA_DIR"
start_geth "$ROLLBACK_DATA_DIR"

echo "[9/9] Verifying an isolated rollback restores exact N-1 state"
(
  cd "$ROOT_DIR"
  npx ts-node src/scripts/test-isolated-l1-origin-engine.ts --verify-rollback
)

cleanup_process
PID=""
echo "Rehearsal passed. Artifacts retained at: $WORK_DIR"
