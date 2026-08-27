#!/usr/bin/env bash
set -Eeuo pipefail

umask 077

readonly ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
readonly CHAIN_ID="420378"
readonly GAS_LIMIT="30000000"
readonly TIMESTAMP="1787788800"
readonly PORT="${TEQOIN_STAGING_BOOTSTRAP_TEST_PORT:-19610}"
readonly PREDICTED_L1_DIAMOND="0x03c4763951A8D66EAdeb156fE01aB1AB27A13325"
readonly KEYSTORE="${STAGING_DEPLOYER_KEYSTORE_FILE:-/root/teqoin-secrets/testnet2-20260825/keystores/staging-deployer}"
readonly PASSWORD="${STAGING_DEPLOYER_KEYSTORE_PASSWORD_FILE:-/root/teqoin-secrets/testnet2-20260825/passwords/staging-deployer.pass}"

WORK_DIR="$(mktemp -d /tmp/teqoin-staging-bootstrap-test.XXXXXX)"
ANVIL_PID=""

cleanup() {
  local status=$?
  if [[ -n "$ANVIL_PID" ]] && kill -0 "$ANVIL_PID" 2>/dev/null; then
    kill -TERM "$ANVIL_PID"
    wait "$ANVIL_PID" 2>/dev/null || true
  fi
  if (( status != 0 )); then
    echo "Bootstrap regression failed; diagnostics: $WORK_DIR" >&2
  else
    rm -rf -- "$WORK_DIR"
  fi
}
trap cleanup EXIT INT TERM

[[ -f "$KEYSTORE" && ! -L "$KEYSTORE" ]] || { echo "Invalid encrypted keystore" >&2; exit 1; }
[[ -f "$PASSWORD" && ! -L "$PASSWORD" ]] || { echo "Invalid password file" >&2; exit 1; }
if ss -ltn 2>/dev/null | grep -Eq ":${PORT}[[:space:]]"; then
  echo "Bootstrap regression port is already in use" >&2
  exit 1
fi

anvil \
  --accounts 0 \
  --disable-default-create2-deployer \
  --chain-id "$CHAIN_ID" \
  --host 127.0.0.1 \
  --port "$PORT" \
  --gas-limit "$GAS_LIMIT" \
  --block-base-fee-per-gas 0 \
  --gas-price 0 \
  --timestamp "$TIMESTAMP" \
  --dump-state "$WORK_DIR/anvil-state.json" \
  --silent \
  >"$WORK_DIR/anvil.log" 2>&1 &
ANVIL_PID=$!

for _ in $(seq 1 150); do
  if curl -fsS -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' \
    "http://127.0.0.1:${PORT}" >/dev/null 2>&1; then
    break
  fi
  kill -0 "$ANVIL_PID" 2>/dev/null || { tail -100 "$WORK_DIR/anvil.log" >&2; exit 1; }
  sleep 0.1
done

cd "$ROOT_DIR"
STAGING_L2_BOOTSTRAP_RPC_URL="http://127.0.0.1:${PORT}" \
STAGING_BALANCE_PHASE=predeploy \
  npm run staging:apply-genesis-balances
STAGING_L2_BOOTSTRAP_RPC_URL="http://127.0.0.1:${PORT}" \
STAGING_PREDICTED_L1_DIAMOND="$PREDICTED_L1_DIAMOND" \
STAGING_DEPLOYER_KEYSTORE_FILE="$KEYSTORE" \
STAGING_DEPLOYER_KEYSTORE_PASSWORD_FILE="$PASSWORD" \
STAGING_L2_BOOTSTRAP_MANIFEST="$WORK_DIR/l2-bootstrap.json" \
  npm run staging:deploy-l2-bootstrap
STAGING_L2_BOOTSTRAP_RPC_URL="http://127.0.0.1:${PORT}" \
STAGING_BALANCE_PHASE=final \
  npm run staging:apply-genesis-balances

kill -TERM "$ANVIL_PID"
wait "$ANVIL_PID"
ANVIL_PID=""

STAGING_ANVIL_STATE_PATH="$WORK_DIR/anvil-state.json" \
STAGING_L2_BOOTSTRAP_MANIFEST="$WORK_DIR/l2-bootstrap.json" \
STAGING_BOOTSTRAP_ALLOC_PATH="$WORK_DIR/bootstrap-alloc.json" \
  npm run staging:extract-bootstrap-alloc

echo "Staging L2 bootstrap regression passed"
