#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CORE_DIR="${TEQOIN_CORE_DIR:-$ROOT_DIR/../teqoin-core}"
CONTRACT_DIR="${TEQOIN_MAINNET_CONTRACTS_DIR:-$ROOT_DIR/mainnet-contracts}"

test -d "$CORE_DIR" || { echo "missing teqoin-core: $CORE_DIR" >&2; exit 1; }
test -d "$CONTRACT_DIR" || { echo "missing candidate contracts: $CONTRACT_DIR" >&2; exit 1; }

if rg -n \
  'BatchHeaderV4|TEQOIN_BATCH_HEADER_V4|TEQOIN_BATCH_GENESIS_V4|decode_submit_batch_blob_calldata_v4' \
  "$CORE_DIR/crates/commitments" "$CORE_DIR/crates/derivation"; then
  echo "legacy Header V4 symbol remains in the post-fork Rust path" >&2
  exit 1
fi

(
  cd "$CONTRACT_DIR"
  python3 script/check_commitment_vectors.py
  forge test --match-path test/LibEncoding.t.sol
)

(
  cd "$CORE_DIR"
  cargo fmt --all -- --check
  cargo test -p teqoin-commitments -p teqoin-batch-codec -p teqoin-derivation
)

echo "Header V5 / Codec V3 consensus gate passed"
