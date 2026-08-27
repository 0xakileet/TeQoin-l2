#!/usr/bin/env bash
set -euo pipefail

# Rotates every transferable role inventoried in
# docs/security/TESTNET1_ADMIN_ROLE_ROTATION_20260825.md. The script is
# intentionally idempotent: a role already held by the replacement is skipped,
# while any unexpected third-party owner aborts the run.

umask 077

OLD_ADDRESS=0x905179aA177fD8727ce67479Fb562f2472704b31
NEW_ADDRESS=0xb901A7965FbFEa2570a3CA97e2ef7605Eb7475b9
OLD_KEY_FILE=${TESTNET1_CURRENT_OWNER_KEY_FILE:-/root/teqoin-secrets/testnet1-current-owner.key}
NEW_KEYSTORE=${TESTNET1_REPLACEMENT_KEYSTORE:-/root/teqoin-secrets/testnet2-20260825/keystores/testnet1-admin-replacement}
NEW_PASSWORD_FILE=${TESTNET1_REPLACEMENT_PASSWORD_FILE:-/root/teqoin-secrets/testnet2-20260825/passwords/testnet1-admin-replacement.pass}
L1_RPC_URL=${L1_RPC_URL:-http://127.0.0.1:8547}
L2_RPC_URL=${L2_RPC_URL:-http://127.0.0.1:8545}
ROTATION_MODE=${ROTATION_MODE:-preflight}
EVIDENCE_DIR=${ROTATION_EVIDENCE_DIR:-/root/teqoin-secrets/testnet2-20260825/rotation-evidence}

DIAMOND=0x2BD57c3Ca216F0D38B18BCFD14595F12DfB13C35
BOND_MANAGER=0x84dEA33A5203b2d24EfC5d1E7d8571B75B59A8A5
FAULT_PROOF_VM=0xBeE05D45E61B8388EeA7E5000B344Ca39908E95F
CHALLENGE_PERIOD=0x75aBf3f0167040e569B220fc577c7A25CE4E9671
DISPUTE_GAME=0xd33004dfD752DE922C7FA1c6500F2E936589aD1E
ZERO_ADDRESS=0x0000000000000000000000000000000000000000
RETIRED_DISPUTE_OWNER=0x4cF609fc3fd878b34c7Ea3D63f732248fd7a5B4c
RETIRED_AUTHORITY_SINK=0x000000000000000000000000000000000000dEaD

L2_OWNED_CONTRACTS=(
  0x15Fb1C8F5849F931C65f1Abf5258e92173EfD786
  0x13439C345Fe109770d29429b3BdFE927b18EeF3B
  0xFCC2A963972AE464CDcEaee864293Fbdc817b137
  0x5E3A9432a2D6eb0c5D362A0A2F58Bc02Db45850D
  0x919aa27d5278BC98bf40BA5a79be468B91f061dA
  0xCab9AFC42DeC5abbFe60dfB45f669a9B855cd0B8
  0xfcc025A3E170DF62de0e25AF7CeAf1C89aBfe6E9
  0xe819EB5be34B20f1FEC012c0DAf960397A0Fb386
  0xB96A869c74Be2eD561D95a77408505371F287d16
  0xBC6ad4965241EA4260eb571C936576a4F537D67B
  0xeAb929AbcCEF3183eE70f2D829eDCbc515282ef1
  0x49E205D83503b55db214192F2d8a17d46EEFbD59
  0xC19813C768eF259C3d2B0180062813EAd54c9AC2
)

fail() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

normalize() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

require_address() {
  local actual=$1 expected=$2 context=$3
  if [[ $(normalize "$actual") != $(normalize "$expected") ]]; then
    fail "$context: expected $expected, observed $actual"
  fi
}

role_state() {
  local rpc=$1 contract=$2
  cast call "$contract" 'owner()(address)' --rpc-url "$rpc"
}

assert_rotatable_owner() {
  local rpc=$1 contract=$2 label=$3 owner
  owner=$(role_state "$rpc" "$contract")
  if [[ $(normalize "$owner") == $(normalize "$NEW_ADDRESS") ]]; then
    printf 'already rotated: %s %s\n' "$label" "$contract"
    return 1
  fi
  require_address "$owner" "$OLD_ADDRESS" "$label owner"
  cast call "$contract" 'transferOwnership(address)' "$NEW_ADDRESS" \
    --from "$OLD_ADDRESS" --rpc-url "$rpc" >/dev/null
  printf 'preflight ok: %s %s\n' "$label" "$contract"
  return 0
}

record_receipt() {
  local network=$1 label=$2 receipt=$3
  mkdir -p "$EVIDENCE_DIR"
  printf '%s\n' "$receipt" > "$EVIDENCE_DIR/${network}-${label}.json"
  local status tx
  status=$(node -e 'const r=JSON.parse(process.argv[1]); process.stdout.write(r.status ?? "")' "$receipt")
  tx=$(node -e 'const r=JSON.parse(process.argv[1]); process.stdout.write(r.transactionHash ?? "")' "$receipt")
  [[ "$status" == "0x1" || "$status" == "1" ]] || fail "$network $label transaction failed: $tx"
  printf 'mined: %-8s %-32s %s\n' "$network" "$label" "$tx"
}

send_old() {
  local network=$1 rpc=$2 label=$3 contract=$4 signature=$5
  shift 5
  local receipt
  receipt=$(cast send "$contract" "$signature" "$@" --rpc-url "$rpc" \
    --private-key "$OLD_PRIVATE_KEY" --json)
  record_receipt "$network" "$label" "$receipt"
}

send_new() {
  local network=$1 rpc=$2 label=$3 contract=$4 signature=$5
  shift 5
  local receipt
  receipt=$(cast send "$contract" "$signature" "$@" --rpc-url "$rpc" \
    --keystore "$NEW_KEYSTORE" --password-file "$NEW_PASSWORD_FILE" --json)
  record_receipt "$network" "$label" "$receipt"
}

[[ -f "$OLD_KEY_FILE" ]] || fail "missing current-owner key file $OLD_KEY_FILE"
[[ -f "$NEW_KEYSTORE" ]] || fail "missing replacement keystore $NEW_KEYSTORE"
[[ -f "$NEW_PASSWORD_FILE" ]] || fail "missing replacement password file $NEW_PASSWORD_FILE"
OLD_PRIVATE_KEY=$(tr -d '[:space:]' < "$OLD_KEY_FILE")
[[ "$OLD_PRIVATE_KEY" =~ ^(0x)?[0-9a-fA-F]{64}$ ]] || fail 'current-owner key file is malformed'
require_address "$(cast wallet address --private-key "$OLD_PRIVATE_KEY")" "$OLD_ADDRESS" 'current-owner signer'
require_address "$(cast wallet address --keystore "$NEW_KEYSTORE" --password-file "$NEW_PASSWORD_FILE")" "$NEW_ADDRESS" 'replacement signer'
[[ $(cast chain-id --rpc-url "$L1_RPC_URL") == 11155111 ]] || fail 'L1 RPC is not Sepolia'
[[ $(cast chain-id --rpc-url "$L2_RPC_URL") == 420377 ]] || fail 'L2 RPC is not testnet-1'

# The deployed testnet-1 OwnershipFacet predates the local two-step source. Detect
# the live selector set instead of assuming an ABI that the diamond does not expose.
pending_owner_facet=$(cast call "$DIAMOND" 'facetAddress(bytes4)(address)' \
  "$(cast sig 'pendingOwner()')" --rpc-url "$L1_RPC_URL")
accept_owner_facet=$(cast call "$DIAMOND" 'facetAddress(bytes4)(address)' \
  "$(cast sig 'acceptOwnership()')" --rpc-url "$L1_RPC_URL")
if [[ "$pending_owner_facet" == "$ZERO_ADDRESS" && "$accept_owner_facet" == "$ZERO_ADDRESS" ]]; then
  DIAMOND_TWO_STEP=false
elif [[ "$pending_owner_facet" != "$ZERO_ADDRESS" && "$accept_owner_facet" != "$ZERO_ADDRESS" ]]; then
  DIAMOND_TWO_STEP=true
else
  fail "diamond ownership selectors are inconsistent: pending=$pending_owner_facet accept=$accept_owner_facet"
fi
printf 'diamond ownership mode: %s\n' "$([[ "$DIAMOND_TWO_STEP" == true ]] && printf two-step || printf one-step)"

printf '%s\n' '--- L1 preflight ---'
diamond_owner=$(role_state "$L1_RPC_URL" "$DIAMOND")
if [[ $(normalize "$diamond_owner") == $(normalize "$OLD_ADDRESS") ]]; then
  if [[ "$DIAMOND_TWO_STEP" == true ]]; then
    diamond_pending=$(cast call "$DIAMOND" 'pendingOwner()(address)' --rpc-url "$L1_RPC_URL")
    if [[ "$diamond_pending" != "$ZERO_ADDRESS" ]] \
      && [[ $(normalize "$diamond_pending") != $(normalize "$NEW_ADDRESS") ]]; then
      fail "diamond has unexpected pending owner $diamond_pending"
    fi
  fi
  cast call "$DIAMOND" 'transferOwnership(address)' "$NEW_ADDRESS" \
    --from "$OLD_ADDRESS" --rpc-url "$L1_RPC_URL" >/dev/null
elif [[ $(normalize "$diamond_owner") != $(normalize "$NEW_ADDRESS") ]]; then
  fail "diamond has unexpected owner $diamond_owner"
fi

bond_owner=$(role_state "$L1_RPC_URL" "$BOND_MANAGER")
bond_treasury=$(cast call "$BOND_MANAGER" 'treasury()(address)' --rpc-url "$L1_RPC_URL")
if [[ $(normalize "$bond_owner") == $(normalize "$OLD_ADDRESS") ]]; then
  cast call "$BOND_MANAGER" 'setTreasury(address)' "$NEW_ADDRESS" \
    --from "$OLD_ADDRESS" --rpc-url "$L1_RPC_URL" >/dev/null
  cast call "$BOND_MANAGER" 'transferOwnership(address)' "$NEW_ADDRESS" \
    --from "$OLD_ADDRESS" --rpc-url "$L1_RPC_URL" >/dev/null
elif [[ $(normalize "$bond_owner") != $(normalize "$NEW_ADDRESS") ]]; then
  fail "BondManager has unexpected owner $bond_owner"
fi
if [[ $(normalize "$bond_treasury") != $(normalize "$OLD_ADDRESS") ]] \
  && [[ $(normalize "$bond_treasury") != $(normalize "$NEW_ADDRESS") ]]; then
  fail "BondManager has unexpected treasury $bond_treasury"
fi

assert_rotatable_owner "$L1_RPC_URL" "$CHALLENGE_PERIOD" ChallengePeriod || true
require_address "$(role_state "$L1_RPC_URL" "$DISPUTE_GAME")" "$RETIRED_DISPUTE_OWNER" 'retired DisputeGame owner'
require_address "$(cast call "$BOND_MANAGER" 'disputeGame()(address)' --rpc-url "$L1_RPC_URL")" "$RETIRED_AUTHORITY_SINK" 'BondManager retired authority'
require_address "$(cast call "$CHALLENGE_PERIOD" 'disputeGame()(address)' --rpc-url "$L1_RPC_URL")" "$RETIRED_AUTHORITY_SINK" 'ChallengePeriod retired authority'
require_address "$(cast call "$DIAMOND" 'getDisputeGame()(address)' --rpc-url "$L1_RPC_URL")" "$RETIRED_AUTHORITY_SINK" 'diamond retired authority'
require_address "$(role_state "$L1_RPC_URL" "$FAULT_PROOF_VM")" "$OLD_ADDRESS" 'legacy FaultProofVM owner'
require_address "$(cast call "$FAULT_PROOF_VM" 'disputeGame()(address)' --rpc-url "$L1_RPC_URL")" "$DISPUTE_GAME" 'legacy FaultProofVM dispute game'

printf '%s\n' '--- L2 preflight ---'
for contract in "${L2_OWNED_CONTRACTS[@]}"; do
  assert_rotatable_owner "$L2_RPC_URL" "$contract" L2-contract || true
done

if [[ "$ROTATION_MODE" != execute ]]; then
  printf '%s\n' 'Preflight complete. Set ROTATION_MODE=execute only after funding checks pass.'
  exit 0
fi

gas_price=$(cast gas-price --rpc-url "$L1_RPC_URL")
old_l1_balance=$(cast balance "$OLD_ADDRESS" --rpc-url "$L1_RPC_URL")
new_l1_balance=$(cast balance "$NEW_ADDRESS" --rpc-url "$L1_RPC_URL")
minimum_old=$((600000 * gas_price))
minimum_new=$((150000 * gas_price))
(( old_l1_balance >= minimum_old )) || fail "old L1 admin needs at least $minimum_old wei; has $old_l1_balance"
(( new_l1_balance >= minimum_new )) || fail "replacement L1 admin needs at least $minimum_new wei; has $new_l1_balance"

printf '%s\n' '--- L1 execution ---'
diamond_owner=$(role_state "$L1_RPC_URL" "$DIAMOND")
if [[ $(normalize "$diamond_owner") == $(normalize "$OLD_ADDRESS") ]]; then
  send_old L1 "$L1_RPC_URL" diamond-transfer "$DIAMOND" 'transferOwnership(address)' "$NEW_ADDRESS"
fi
diamond_owner=$(role_state "$L1_RPC_URL" "$DIAMOND")
if [[ $(normalize "$diamond_owner") != $(normalize "$NEW_ADDRESS") ]]; then
  [[ "$DIAMOND_TWO_STEP" == true ]] || fail "one-step diamond transfer did not set owner: $diamond_owner"
  require_address "$(cast call "$DIAMOND" 'pendingOwner()(address)' --rpc-url "$L1_RPC_URL")" "$NEW_ADDRESS" 'diamond pending owner'
  send_new L1 "$L1_RPC_URL" diamond-accept "$DIAMOND" 'acceptOwnership()'
fi

bond_owner=$(role_state "$L1_RPC_URL" "$BOND_MANAGER")
if [[ $(normalize "$bond_owner") == $(normalize "$OLD_ADDRESS") ]]; then
  if [[ $(normalize "$(cast call "$BOND_MANAGER" 'treasury()(address)' --rpc-url "$L1_RPC_URL")") != $(normalize "$NEW_ADDRESS") ]]; then
    send_old L1 "$L1_RPC_URL" bond-treasury "$BOND_MANAGER" 'setTreasury(address)' "$NEW_ADDRESS"
  fi
  send_old L1 "$L1_RPC_URL" bond-owner "$BOND_MANAGER" 'transferOwnership(address)' "$NEW_ADDRESS"
fi
for item in "ChallengePeriod:$CHALLENGE_PERIOD"; do
  label=${item%%:*}; contract=${item#*:}
  if [[ $(normalize "$(role_state "$L1_RPC_URL" "$contract")") == $(normalize "$OLD_ADDRESS") ]]; then
    send_old L1 "$L1_RPC_URL" "${label,,}-owner" "$contract" 'transferOwnership(address)' "$NEW_ADDRESS"
  fi
done

printf '%s\n' '--- L2 execution ---'
index=0
for contract in "${L2_OWNED_CONTRACTS[@]}"; do
  if [[ $(normalize "$(role_state "$L2_RPC_URL" "$contract")") == $(normalize "$OLD_ADDRESS") ]]; then
    send_old L2 "$L2_RPC_URL" "owner-$index" "$contract" 'transferOwnership(address)' "$NEW_ADDRESS"
  fi
  index=$((index + 1))
done

printf '%s\n' '--- verification ---'
require_address "$(role_state "$L1_RPC_URL" "$DIAMOND")" "$NEW_ADDRESS" 'diamond owner'
require_address "$(role_state "$L1_RPC_URL" "$BOND_MANAGER")" "$NEW_ADDRESS" 'BondManager owner'
require_address "$(cast call "$BOND_MANAGER" 'treasury()(address)' --rpc-url "$L1_RPC_URL")" "$NEW_ADDRESS" 'BondManager treasury'
require_address "$(role_state "$L1_RPC_URL" "$CHALLENGE_PERIOD")" "$NEW_ADDRESS" 'ChallengePeriod owner'
require_address "$(role_state "$L1_RPC_URL" "$DISPUTE_GAME")" "$RETIRED_DISPUTE_OWNER" 'retired DisputeGame owner'
require_address "$(cast call "$BOND_MANAGER" 'disputeGame()(address)' --rpc-url "$L1_RPC_URL")" "$RETIRED_AUTHORITY_SINK" 'BondManager retired authority'
require_address "$(cast call "$CHALLENGE_PERIOD" 'disputeGame()(address)' --rpc-url "$L1_RPC_URL")" "$RETIRED_AUTHORITY_SINK" 'ChallengePeriod retired authority'
require_address "$(cast call "$DIAMOND" 'getDisputeGame()(address)' --rpc-url "$L1_RPC_URL")" "$RETIRED_AUTHORITY_SINK" 'diamond retired authority'
for contract in "${L2_OWNED_CONTRACTS[@]}"; do
  require_address "$(role_state "$L2_RPC_URL" "$contract")" "$NEW_ADDRESS" "L2 owner $contract"
done
printf '%s\n' 'Rotation complete. Legacy FaultProofVM remains explicitly non-transferable.'
