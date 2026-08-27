#!/usr/bin/env bash
set -Eeuo pipefail

umask 077

readonly ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
readonly GETH_SOURCE="${TEQOIN_GETH_SOURCE:-$(cd "$ROOT_DIR/../teqoin-geth" && pwd)}"
readonly CONTRACT_SOURCE="${TEQOIN_CONTRACT_SOURCE:-$ROOT_DIR/mainnet-contracts}"
readonly EXPECTED_GETH_REVISION="5a8c96dcf3e1209e92ea1f49f30c7a94da31e6dc"
readonly EXPECTED_CONTRACT_REVISION="31bc79057edc35a498adab1a415e2e1874f384ed"
readonly EXPECTED_COMMITMENTS_SHA256="1d7c8ec531e5aa57f2db0604d4307704bf62821a0a1eb139e1eb7a3dd91ad1b5"
readonly EXPECTED_LIMITS_SHA256="24a743e74e1f18d013d652ab2c782c47b52a26698b2360631472c625fdec46e4"
readonly L2_CHAIN_ID="420378"
readonly L2_GAS_LIMIT="30000000"
readonly GENESIS_TIMESTAMP="${TEQOIN_STAGING_GENESIS_TIMESTAMP:-1787788800}"
readonly PREDICTED_L1_DIAMOND="${TEQOIN_STAGING_PREDICTED_L1_DIAMOND:-0x03c4763951A8D66EAdeb156fE01aB1AB27A13325}"
readonly CANDIDATE_ID="${TEQOIN_STAGING_GENESIS_CANDIDATE_ID:-testnet2-genesis-20260827-v1}"
readonly OUTPUT_ROOT="${TEQOIN_STAGING_GENESIS_OUTPUT_ROOT:-$ROOT_DIR/deployments/staging/candidates}"
readonly OUTPUT_DIR="$OUTPUT_ROOT/$CANDIDATE_ID"
readonly DEPLOYER_KEYSTORE="${STAGING_DEPLOYER_KEYSTORE_FILE:-/root/teqoin-secrets/testnet2-20260825/keystores/staging-deployer}"
readonly DEPLOYER_PASSWORD="${STAGING_DEPLOYER_KEYSTORE_PASSWORD_FILE:-/root/teqoin-secrets/testnet2-20260825/passwords/staging-deployer.pass}"
readonly ANVIL_PORT="${TEQOIN_STAGING_ANVIL_PORT:-19610}"
readonly NODE_A_HTTP_PORT="${TEQOIN_STAGING_NODE_A_HTTP_PORT:-19611}"
readonly NODE_A_AUTH_PORT="${TEQOIN_STAGING_NODE_A_AUTH_PORT:-19612}"
readonly NODE_B_HTTP_PORT="${TEQOIN_STAGING_NODE_B_HTTP_PORT:-19613}"
readonly NODE_B_AUTH_PORT="${TEQOIN_STAGING_NODE_B_AUTH_PORT:-19614}"

WORK_DIR=""
ANVIL_PID=""
GETH_PID=""
OUTPUT_TMP=""

die() {
  echo "ERROR: $*" >&2
  exit 1
}

stop_pid() {
  local pid="${1:-}"
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    kill -TERM "$pid"
    wait "$pid" 2>/dev/null || true
  fi
}

cleanup() {
  stop_pid "$GETH_PID"
  stop_pid "$ANVIL_PID"
  if [[ -n "$WORK_DIR" && -d "$WORK_DIR" ]]; then
    rm -rf -- "$WORK_DIR"
  fi
  if [[ -n "$OUTPUT_TMP" && -d "$OUTPUT_TMP" ]]; then
    rm -rf -- "$OUTPUT_TMP"
  fi
}
trap cleanup EXIT INT TERM

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "Missing required command: $1"
}

require_clean_revision() {
  local repo="$1"
  local expected="$2"
  local name="$3"
  [[ "$(git -C "$repo" rev-parse HEAD)" == "$expected" ]] || die "$name revision drift"
  [[ -z "$(git -C "$repo" status --porcelain)" ]] || die "$name worktree is not clean"
}

require_secret_file() {
  local path="$1"
  [[ "$path" = /* ]] || die "Secret path must be absolute: $path"
  [[ -f "$path" && ! -L "$path" ]] || die "Secret path must be a regular non-symlink: $path"
  local mode links
  mode="$(stat -c '%a' "$path")"
  links="$(stat -c '%h' "$path")"
  (( (8#$mode & 077) == 0 )) || die "Secret file has group/other permissions: $path"
  [[ "$links" == "1" ]] || die "Secret file must not have hard links: $path"
  case "$path" in
    "$ROOT_DIR"/*|"$GETH_SOURCE"/*|"$CONTRACT_SOURCE"/*) die "Secret file is inside a worktree: $path" ;;
  esac
}

wait_for_rpc() {
  local url="$1"
  local pid="$2"
  local log="$3"
  for _ in $(seq 1 150); do
    if curl -fsS -H 'content-type: application/json' \
      --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' \
      "$url" >/dev/null 2>&1; then
      return
    fi
    if ! kill -0 "$pid" 2>/dev/null; then
      tail -100 "$log" >&2 || true
      die "RPC process exited before becoming ready: $url"
    fi
    sleep 0.1
  done
  tail -100 "$log" >&2 || true
  die "Timed out waiting for RPC: $url"
}

assert_ports_free() {
  command -v ss >/dev/null 2>&1 || return
  local ports="${ANVIL_PORT}|${NODE_A_HTTP_PORT}|${NODE_A_AUTH_PORT}|${NODE_B_HTTP_PORT}|${NODE_B_AUTH_PORT}"
  if ss -ltn | grep -Eq ":(${ports})[[:space:]]"; then
    die "One or more loopback rehearsal ports are already in use"
  fi
}

start_geth() {
  local datadir="$1"
  local http_port="$2"
  local auth_port="$3"
  local log="$4"
  "$OUTPUT_TMP/teqoin-geth" \
    --config "$WORK_DIR/geth-isolated.toml" \
    --datadir "$datadir" \
    --networkid "$L2_CHAIN_ID" \
    --http --http.addr 127.0.0.1 --http.port "$http_port" --http.api eth,net,web3 \
    --http.vhosts localhost,127.0.0.1 \
    --authrpc.addr 127.0.0.1 --authrpc.port "$auth_port" \
    --authrpc.jwtsecret "$WORK_DIR/jwt.hex" --authrpc.vhosts localhost,127.0.0.1 \
    --ipcdisable --nodiscover --maxpeers 0 --nat none --syncmode full --verbosity 3 \
    >"$log" 2>&1 &
  GETH_PID=$!
  wait_for_rpc "http://127.0.0.1:${http_port}" "$GETH_PID" "$log"
}

for tool in git node npm forge anvil curl python3 sha256sum openssl cmp stat; do
  require_command "$tool"
done
[[ -x /usr/local/go/bin/go ]] || die "Pinned Go toolchain is missing at /usr/local/go/bin/go"
[[ "$GENESIS_TIMESTAMP" =~ ^[0-9]+$ ]] || die "Genesis timestamp must be an integer"
(( GENESIS_TIMESTAMP > 0 && GENESIS_TIMESTAMP <= $(date +%s) )) || die "Genesis timestamp must be positive and not in the future"
[[ ! -e "$OUTPUT_DIR" ]] || die "Candidate output already exists: $OUTPUT_DIR"
assert_ports_free
require_clean_revision "$GETH_SOURCE" "$EXPECTED_GETH_REVISION" "TeQoin Geth"
require_clean_revision "$CONTRACT_SOURCE" "$EXPECTED_CONTRACT_REVISION" "settlement contracts"
require_secret_file "$DEPLOYER_KEYSTORE"
require_secret_file "$DEPLOYER_PASSWORD"

[[ "$(sha256sum "$CONTRACT_SOURCE/spec/COMMITMENTS.md" | awk '{print $1}')" == "$EXPECTED_COMMITMENTS_SHA256" ]] \
  || die "COMMITMENTS.md approval hash drift"
[[ "$(sha256sum "$CONTRACT_SOURCE/spec/L1_ORIGIN_LIMITS_CHANGE_REVIEW.md" | awk '{print $1}')" == "$EXPECTED_LIMITS_SHA256" ]] \
  || die "L1 origin limits approval hash drift"

WORK_DIR="$(mktemp -d /tmp/teqoin-staging-genesis.XXXXXX)"
mkdir -p "$OUTPUT_ROOT"
OUTPUT_TMP="$(mktemp -d "$OUTPUT_ROOT/.${CANDIDATE_ID}.tmp.XXXXXX")"
mkdir -p "$WORK_DIR/node-a" "$WORK_DIR/node-b" "$OUTPUT_TMP/logs"

echo "[1/11] Running source and contract gates"
(
  cd "$ROOT_DIR"
  npm run build -- --pretty false
  npm run test:staging-genesis
  forge test --match-contract L1GasPriceOracleTest
) >"$OUTPUT_TMP/logs/build-host-gates.log" 2>&1
(
  cd "$CONTRACT_SOURCE"
  forge fmt --check
  python3 script/check_commitment_vectors.py
  python3 script/check_system_config_v4_vector.py
  forge test
) >"$OUTPUT_TMP/logs/settlement-contract-gates.log" 2>&1

echo "[2/11] Building the pinned execution client twice"
for target in "$WORK_DIR/geth-a" "$WORK_DIR/geth-b"; do
  (
    cd "$GETH_SOURCE"
    GOTOOLCHAIN=local /usr/local/go/bin/go build -trimpath -buildvcs=true -o "$target" ./cmd/geth
  )
done
cmp "$WORK_DIR/geth-a" "$WORK_DIR/geth-b" || die "Geth build is not reproducible"
install -m 0755 "$WORK_DIR/geth-a" "$OUTPUT_TMP/teqoin-geth"
/usr/local/go/bin/go version -m "$OUTPUT_TMP/teqoin-geth" >"$OUTPUT_TMP/teqoin-geth.buildinfo.txt"

echo "[3/11] Building exact L2 contract artifacts"
(
  cd "$CONTRACT_SOURCE"
  forge build --force
)
(
  cd "$ROOT_DIR"
  forge build --force
)

echo "[4/11] Starting the zero-account, loopback-only bootstrap chain"
anvil \
  --accounts 0 \
  --disable-default-create2-deployer \
  --chain-id "$L2_CHAIN_ID" \
  --host 127.0.0.1 \
  --port "$ANVIL_PORT" \
  --gas-limit "$L2_GAS_LIMIT" \
  --block-base-fee-per-gas 0 \
  --gas-price 0 \
  --timestamp "$GENESIS_TIMESTAMP" \
  --dump-state "$WORK_DIR/anvil-state.json" \
  --silent \
  >"$OUTPUT_TMP/logs/anvil-bootstrap.log" 2>&1 &
ANVIL_PID=$!
wait_for_rpc "http://127.0.0.1:${ANVIL_PORT}" "$ANVIL_PID" "$OUTPUT_TMP/logs/anvil-bootstrap.log"

echo "[5/11] Applying public balances and deploying exactly four L2 system contracts"
if ! (
  cd "$ROOT_DIR"
  STAGING_L2_BOOTSTRAP_RPC_URL="http://127.0.0.1:${ANVIL_PORT}" \
  STAGING_BALANCE_PHASE=predeploy \
    npm run staging:apply-genesis-balances &&
  STAGING_L2_BOOTSTRAP_RPC_URL="http://127.0.0.1:${ANVIL_PORT}" \
  STAGING_PREDICTED_L1_DIAMOND="$PREDICTED_L1_DIAMOND" \
  STAGING_DEPLOYER_KEYSTORE_FILE="$DEPLOYER_KEYSTORE" \
  STAGING_DEPLOYER_KEYSTORE_PASSWORD_FILE="$DEPLOYER_PASSWORD" \
  STAGING_L2_BOOTSTRAP_MANIFEST="$WORK_DIR/l2-bootstrap.json" \
    npm run staging:deploy-l2-bootstrap &&
  STAGING_L2_BOOTSTRAP_RPC_URL="http://127.0.0.1:${ANVIL_PORT}" \
  STAGING_BALANCE_PHASE=final \
    npm run staging:apply-genesis-balances
) >"$OUTPUT_TMP/logs/l2-bootstrap-deployment.log" 2>&1; then
  tail -120 "$OUTPUT_TMP/logs/l2-bootstrap-deployment.log" >&2 || true
  die "L2 bootstrap deployment failed"
fi

stop_pid "$ANVIL_PID"
ANVIL_PID=""
[[ -s "$WORK_DIR/anvil-state.json" ]] || die "Anvil did not export bootstrap state"

echo "[6/11] Extracting and validating the complete bootstrap allocation"
if ! (
  cd "$ROOT_DIR"
  STAGING_ANVIL_STATE_PATH="$WORK_DIR/anvil-state.json" \
  STAGING_L2_BOOTSTRAP_MANIFEST="$WORK_DIR/l2-bootstrap.json" \
  STAGING_BOOTSTRAP_ALLOC_PATH="$OUTPUT_TMP/bootstrap-alloc.json" \
    npm run staging:extract-bootstrap-alloc
) >"$OUTPUT_TMP/logs/bootstrap-allocation.log" 2>&1; then
  tail -120 "$OUTPUT_TMP/logs/bootstrap-allocation.log" >&2 || true
  die "Bootstrap allocation extraction failed"
fi
install -m 0644 "$WORK_DIR/l2-bootstrap.json" "$OUTPUT_TMP/l2-bootstrap.json"

echo "[7/11] Assembling the canonical genesis candidate"
if ! (
  cd "$ROOT_DIR"
  STAGING_BOOTSTRAP_ALLOC_PATH="$OUTPUT_TMP/bootstrap-alloc.json" \
  STAGING_GENESIS_TIMESTAMP="$GENESIS_TIMESTAMP" \
  STAGING_GENESIS_OUTPUT="$OUTPUT_TMP/genesis.json" \
    npm run staging:assemble-genesis
) >"$OUTPUT_TMP/logs/genesis-assembly.log" 2>&1; then
  tail -120 "$OUTPUT_TMP/logs/genesis-assembly.log" >&2 || true
  die "Genesis assembly failed"
fi

echo "[8/11] Initializing two independent clean Geth datadirs"
"$OUTPUT_TMP/teqoin-geth" init --datadir "$WORK_DIR/node-a" "$OUTPUT_TMP/genesis.json" \
  >"$OUTPUT_TMP/logs/geth-init-a.log" 2>&1
"$OUTPUT_TMP/teqoin-geth" init --datadir "$WORK_DIR/node-b" "$OUTPUT_TMP/genesis.json" \
  >"$OUTPUT_TMP/logs/geth-init-b.log" 2>&1
printf '%064x\n' 1 >"$WORK_DIR/jwt.hex"
chmod 0600 "$WORK_DIR/jwt.hex"
cat >"$WORK_DIR/geth-isolated.toml" <<'TOML'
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

echo "[9/11] Reading block zero and every allocation from node A"
start_geth "$WORK_DIR/node-a" "$NODE_A_HTTP_PORT" "$NODE_A_AUTH_PORT" "$OUTPUT_TMP/logs/geth-node-a.log"
if ! (
  cd "$ROOT_DIR"
  STAGING_GENESIS_RPC_URL="http://127.0.0.1:${NODE_A_HTTP_PORT}" \
  STAGING_GENESIS_PATH="$OUTPUT_TMP/genesis.json" \
  STAGING_GENESIS_INSPECTION_OUTPUT="$WORK_DIR/inspection-a.json" \
    npm run staging:inspect-genesis
) >"$OUTPUT_TMP/logs/genesis-inspection-a.log" 2>&1; then
  tail -120 "$OUTPUT_TMP/logs/genesis-inspection-a.log" >&2 || true
  die "Node A genesis inspection failed"
fi
stop_pid "$GETH_PID"
GETH_PID=""

echo "[10/11] Repeating the independent block-zero read on node B"
start_geth "$WORK_DIR/node-b" "$NODE_B_HTTP_PORT" "$NODE_B_AUTH_PORT" "$OUTPUT_TMP/logs/geth-node-b.log"
if ! (
  cd "$ROOT_DIR"
  STAGING_GENESIS_RPC_URL="http://127.0.0.1:${NODE_B_HTTP_PORT}" \
  STAGING_GENESIS_PATH="$OUTPUT_TMP/genesis.json" \
  STAGING_GENESIS_INSPECTION_OUTPUT="$WORK_DIR/inspection-b.json" \
    npm run staging:inspect-genesis
) >"$OUTPUT_TMP/logs/genesis-inspection-b.log" 2>&1; then
  tail -120 "$OUTPUT_TMP/logs/genesis-inspection-b.log" >&2 || true
  die "Node B genesis inspection failed"
fi
stop_pid "$GETH_PID"
GETH_PID=""
cmp "$WORK_DIR/inspection-a.json" "$WORK_DIR/inspection-b.json" \
  || die "Independent Geth initializations disagree"
install -m 0644 "$WORK_DIR/inspection-a.json" "$OUTPUT_TMP/genesis-inspection.json"

for log in "$OUTPUT_TMP/logs/geth-node-a.log" "$OUTPUT_TMP/logs/geth-node-b.log"; do
  rg -q 'P2P server will be useless, neither dialing nor listening' "$log" \
    || die "Geth did not confirm P2P was fully disabled"
  if rg -q 'RLPx listener up|UDP listener up' "$log"; then
    die "Unexpected Geth P2P listener in genesis verification"
  fi
done

echo "[11/11] Producing the immutable review report and checksums"
GETH_SHA256="$(sha256sum "$OUTPUT_TMP/teqoin-geth" | awk '{print $1}')"
GENESIS_SHA256="$(sha256sum "$OUTPUT_TMP/genesis.json" | awk '{print $1}')"
ORACLE_SOURCE_SHA256="$(sha256sum "$ROOT_DIR/src/contracts/l2/L1GasPriceOracle.sol" | awk '{print $1}')"
ANVIL_SHA256="$(sha256sum "$(command -v anvil)" | awk '{print $1}')"
SEQUENCER_BASE_REVISION="$(git -C "$ROOT_DIR" rev-parse HEAD)"
(
  cd "$ROOT_DIR"
  sha256sum \
    package.json \
    package-lock.json \
    foundry.toml \
    ops/staging/build-genesis-candidate.sh \
    src/contracts/l2/L1GasPriceOracle.sol \
    src/scripts/apply-staging-genesis-balances.ts \
    src/scripts/assemble-staging-genesis.ts \
    src/scripts/deploy-staging-l2-bootstrap.ts \
    src/scripts/extract-staging-bootstrap-alloc.ts \
    src/scripts/inspect-staging-genesis-rpc.ts \
    src/services/secure-signing-wallet.ts \
    src/services/staging-genesis.ts \
    src/services/staging-network.ts \
    src/services/testnet-hardfork-activation.ts \
    src/services/testnet-hardfork-checkpoint.ts \
    >"$OUTPUT_TMP/generator-sources.sha256"
)
GENERATOR_SOURCES_SHA256="$(sha256sum "$OUTPUT_TMP/generator-sources.sha256" | awk '{print $1}')"
{
  node --version
  npm --version
  forge --version | head -1
  anvil --version | head -1
  /usr/local/go/bin/go version
} >"$OUTPUT_TMP/toolchain.txt"
cat >"$OUTPUT_TMP/source-manifest.json" <<JSON
{
  "schema": "teqoin.stagingGenesisSourceManifest.v1",
  "candidateId": "$CANDIDATE_ID",
  "l2ChainId": "$L2_CHAIN_ID",
  "genesisTimestamp": "$GENESIS_TIMESTAMP",
  "predictedL1Diamond": "$PREDICTED_L1_DIAMOND",
  "components": {
    "teqoinGethRevision": "$EXPECTED_GETH_REVISION",
    "teqoinGethBinarySha256": "$GETH_SHA256",
    "settlementContractsRevision": "$EXPECTED_CONTRACT_REVISION",
    "commitmentsSpecSha256": "$EXPECTED_COMMITMENTS_SHA256",
    "originLimitsReviewSha256": "$EXPECTED_LIMITS_SHA256",
    "l1GasPriceOracleSourceSha256": "$ORACLE_SOURCE_SHA256",
    "anvilBinarySha256": "$ANVIL_SHA256",
    "sequencerBaseRevision": "$SEQUENCER_BASE_REVISION",
    "generatorSourcesSha256": "$GENERATOR_SOURCES_SHA256",
    "generatorSourceMode": "content-addressed selected files; broader build worktree may contain unrelated changes"
  }
}
JSON
chmod 0644 "$OUTPUT_TMP/source-manifest.json"

python3 - "$OUTPUT_TMP" "$GENESIS_SHA256" <<'PY'
import json,sys
from pathlib import Path
out=Path(sys.argv[1]); genesis_sha=sys.argv[2]
g=json.loads((out/'genesis.json').read_text())
i=json.loads((out/'genesis-inspection.json').read_text())
s=json.loads((out/'source-manifest.json').read_text())
rows=[]
for address,account in i['accounts'].items():
    role='allocation'
    systems={v.lower():k for k,v in g['_teqoin']['systemContracts'].items()}
    if address in systems: role=systems[address]
    elif address == '0x02daabbe33886c02e070ce545b39890c5477e2c6': role='deployer'
    elif address == '0xb33614a9f1fdd6097989b46ee5472d6a455fc92b': role='sequencer'
    elif address == '0xce50086f431ca68249d765fb508b09714a732ac2': role='feeOracleUpdater'
    elif address == '0x42000000000000000000000000000000000000fe': role='l1OriginReplayRegistry'
    rows.append((role,address,account))
rows.sort(key=lambda x:(x[0],x[1]))
lines=[
'# TeQoin Private Testnet-2 Genesis Candidate', '',
'> Approval gate: this candidate has not been used to start a chain or deploy L1 settlement.', '',
'## Block Zero', '',
'| Field | Value |', '| --- | --- |',
f"| L2 chain ID | `{i['chainId']}` |",
f"| Genesis timestamp | `{i['blockZero']['timestamp']}` |",
f"| Genesis file SHA-256 | `{genesis_sha}` |",
f"| Block hash | `{i['blockZero']['hash']}` |",
f"| State root | `{i['blockZero']['stateRoot']}` |",
f"| L2 message-passer storage root | `{i['l2MessagePasserStorageRoot']}` |",
f"| Gas limit | `{i['blockZero']['gasLimit']}` |",
f"| Initial base fee | `{i['blockZero']['baseFeePerGas']}` |", '',
'## Complete Allocation', '',
'| Role | Address | Balance (wei) | Nonce | Code hash | Storage root |',
'| --- | --- | ---: | ---: | --- | --- |']
for role,address,a in rows:
    lines.append(f"| {role} | `{address}` | `{a['balanceWei']}` | `{a['nonce']}` | `{a['codeHash']}` | `{a['storageRoot']}` |")
lines += ['', '## Frozen Components', '',
'| Component | Value |', '| --- | --- |',
f"| TeQoin Geth revision | `{s['components']['teqoinGethRevision']}` |",
f"| TeQoin Geth binary SHA-256 | `{s['components']['teqoinGethBinarySha256']}` |",
f"| Settlement contracts revision | `{s['components']['settlementContractsRevision']}` |",
f"| `COMMITMENTS.md` SHA-256 | `{s['components']['commitmentsSpecSha256']}` |",
f"| Origin limits review SHA-256 | `{s['components']['originLimitsReviewSha256']}` |",
f"| L1 gas oracle source SHA-256 | `{s['components']['l1GasPriceOracleSourceSha256']}` |",
f"| Anvil binary SHA-256 | `{s['components']['anvilBinarySha256']}` |",
f"| Genesis generator sources SHA-256 | `{s['components']['generatorSourcesSha256']}` |",
f"| Sequencer repository base revision | `{s['components']['sequencerBaseRevision']}` |", '',
'## Verification', '',
'- Two clean Geth datadirs initialized from the same canonical JSON.',
'- Both independently returned byte-identical block-zero and account-proof reports.',
'- Bootstrap contained exactly four deployment transactions and no default Anvil accounts.',
'- P2P dialing and listening were disabled during both inspections.',
'- No L1 contract was deployed and no staging block 1 was produced.', '',
'## Approval Boundary', '',
'Approval of this document authorizes only the later L1 deployment gate. It does not authorize chain startup, checkpoint signing, or production of block 1.', '']
(out/'GENESIS_CANDIDATE_REPORT.md').write_text('\n'.join(lines))
PY
chmod 0644 "$OUTPUT_TMP/GENESIS_CANDIDATE_REPORT.md"

(
  cd "$OUTPUT_TMP"
  find . -type f ! -name SHA256SUMS -printf '%P\n' | sort | xargs sha256sum >SHA256SUMS
)
chmod 0644 "$OUTPUT_TMP/SHA256SUMS"
find "$OUTPUT_TMP" -type d -exec chmod 0755 {} +
find "$OUTPUT_TMP" -type f ! -name teqoin-geth -exec chmod 0644 {} +
mv "$OUTPUT_TMP" "$OUTPUT_DIR"
OUTPUT_TMP=""

echo "Genesis candidate generated. Review only; no chain was started."
echo "Output: $OUTPUT_DIR"
cat "$OUTPUT_DIR/GENESIS_CANDIDATE_REPORT.md"
