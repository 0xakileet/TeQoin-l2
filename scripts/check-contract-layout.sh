#!/usr/bin/env bash
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$ROOT"

status=0
canonical="sequencer/src/contracts"

echo "== Contract layout check =="

for old_root in abi contract-registry faucet faultproof-cannon fraudproof verification; do
  if [ -e "$old_root" ]; then
    echo "ERROR: obsolete root-level contract path exists: $old_root"
    status=1
  fi
done

unexpected_solidity="$({
  find . \
    -path './.git' -prune -o \
    -path './backups' -prune -o \
    -path './vendor' -prune -o \
    -path './teqoin-geth' -prune -o \
    -path './sequencer/mainnet-contracts' -prune -o \
    -path '*/node_modules' -prune -o \
    -path '*/out' -prune -o \
    -path '*/cache' -prune -o \
    -path '*/target' -prune -o \
    -type f -name '*.sol' -print
} | grep -Ev '^\./sequencer/(src/contracts|test)/' || true)"

if [ -n "$unexpected_solidity" ]; then
  echo "ERROR: Solidity files exist outside the canonical source/test trees:"
  printf '%s\n' "$unexpected_solidity"
  status=1
fi

if [ ! -f "$canonical/contract-status.json" ]; then
  echo "ERROR: missing canonical contract status registry"
  status=1
fi

python3 - <<'PY' || status=1
import json
from pathlib import Path

root = Path("sequencer/src/contracts")
for path in sorted(root.rglob("*.json")):
    json.loads(path.read_text())
print("Contract JSON validation passed.")
PY

if [ "$status" -eq 0 ]; then
  echo "Contract layout check passed. Canonical root: $canonical"
else
  echo "Contract layout check failed."
fi

exit "$status"
