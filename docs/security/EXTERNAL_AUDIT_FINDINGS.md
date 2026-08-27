# 🔴 Aggressive Security Audit — FraudProof System

## Summary: 6 Critical, 4 High, 5 Medium, 3 Low — **NOT PRODUCTION READY**

---

# 🔴 CRITICAL

## C-01. Bisection Protocol Never Terminates — Infinite Loop (DoS)

**File:** `DisputeGame.sol:255-297`

When `rangeEnd - rangeStart == 1`, integer division at line 257 gives `midStep = (rangeStart + rangeEnd) / 2 = rangeStart`. Both parties always claim the state at `rangeStart` (the agreed-upon pre-state), so they always agree — `rangeStart` never changes and the round counter increments forever. The dispute can never resolve.

**Proof:**
- `totalSteps = 4` → range `[0,4]`, mid=2, disagree → range `[0,2]`
- mid=1, disagree → range `[0,1]`
- mid=0, both claim `state_at_0` → agree → range stays `[0,1]` → **∞ loop**
- `resolveDispute()` at line 333 checks `rangeEnd-rangeStart > 1`, which is false → revert

**Fix:** Redesign bisection. After agreement at `rangeStart`, mid must advance; or terminate when `rangeEnd - rangeStart == 1` and proceed directly to resolution.

---

## C-02. FaultProofVM Hash Doesn't Match Real L2 State Roots

**File:** `FaultProofVM.sol:379-384`

```solidity
function _hashAccountStates(...) internal pure returns (bytes32) {
    return keccak256(abi.encode(_accounts, _storage));
}
```

The VM computes state hashes as flat `keccak256(abi.encode(...))` while the SequencerFacetV3 stores real Merkle Patricia Trie roots as `postStateRoot`. These are **incommensurable**. The hash comparison at line 143 will **always fail** for any real L2 commitment, making the entire fraud proof system **inoperable**.

**Fix:** The VM must compute actual Merkle Patricia Trie roots matching the L2 execution environment.

---

## C-03. resolveDispute Uses Wrong Post-State (Defender's Midpoint Instead of Boundary Root)

**File:** `DisputeGame.sol:341-349`

```solidity
(bool valid, ) = faultProofVM.verifyStep(
    d.agreedStateRoot,    // state at rangeStart
    d.defenderClaim,      // ⚠️ defender's LAST MIDPOINT claim, NOT rangeEnd state
    _claim
);
```

After the final round with range `[n, n+1]`, `midStep = n`, the defender claims `state_at_n` (= `agreedStateRoot`). Resolution tries to verify a transition from `state_X` to `state_X` — both pre and post are identical. Any transition that actually changes state will **fail**, meaning the defender can **never win** a fully bisected dispute.

**The test files bypass this** by never calling `respondBisection()` and going straight to `resolveDispute()` with `rangeEnd - rangeStart == 1` from the initial setup (using single-block batches).

**Fix:** Track the defender's post-state root at `rangeEnd` separately from the midpoint claim.

---

## C-04. Excess Bond Payment Lost on Slash — No Refund of Overpayment

**File:** `BondManager.sol:127-131`

```solidity
function lockBond(...) external payable onlyDisputeGame {
    if (msg.value < bondAmount) revert InsufficientBond();
    // ⚠️ No check for msg.value > bondAmount — excess is absorbed
    bonds[_party][_disputeId] = msg.value;  // full msg.value stored
```

If a challenger sends 2 ETH for a 1 ETH bond, `bonds[party][id] = 2 ETH`. On `slashBond()`, the full 2 ETH is slashed (loser loses 2 ETH, not 1 ETH). On `refundBond()`, the full amount is returned, so this is exploitable asymmetrically — **an honest party who overpays loses the excess if slashed**.

**Fix:** `require(msg.value == bondAmount, "Exact bond required")`.

---

## C-05. ERC20 State Verifiers Don't Validate Storage Slot Keys

**File:** `FaultProofVM.sol:230-266, 272-307, 313-347`

In `_verifyErc20Transfer`, `_verifyErc20Mint`, and `_verifyErc20Burn`:

```solidity
if (
    c.preStorage[0].slot != c.postStorage[0].slot ||  // only checks CONSISTENCY
    c.preStorage[1].slot != c.postStorage[1].slot     // never checks CORRECT SLOT KEY
) { ... }
```

The verifiers check that pre/post slots are *the same*, but never verify that the slot keys are the actual ERC20 `balanceOf` or `totalSupply` storage slots. For standard ERC20, `balanceOf[holder]` is at slot `keccak256(abi.encode(holder, 0))`. An attacker can provide **any slot keys** with fabricated values, and as long as they're consistent pre/post with the right balance difference, verification passes.

**Proof:** Both `preStorage[0].account` and `preStorage[1].account` are checked against `c.to` (the token contract), but the *slot keys* themselves are never validated against the actual from/to addresses.

**Fix:** Compute the expected balanceOf slot for sender/receiver and verify match.

---

## C-06. `anchorStateCommitment` Sets Fraudulent `transactionsRoot`

**File:** `SequencerFacetV3.sol:182`

```solidity
s.stateCommitments[_batchNumber] = LibAppStorage.StateCommitmentData({
    ...
    transactionsRoot: _postStateRoot,  // ⚠️ WRONG: should be tx Merkle root
    ...
});
```

The transactions root is set to the post-state root instead of the actual Merkle root of batch transactions. This creates a state commitment with semantically invalid data that could be used to bypass transaction root verification in other system components.

---

# 🟠 HIGH

## H-01. `_verifyStorageWrite` Always Returns `false` — Blocks All Generic State Transitions

**File:** `FaultProofVM.sol:367`

```solidity
return (false, "Generic storage writes require real VM proof");
```

Any L2 transaction that involves arbitrary storage writes (which is nearly all of them) **always fails** verification. Combined with C-02 (incompatible hashing), this system cannot verify any real L2 state transition.

---

## H-02. Owner Can Call `verifyStep` Directly (Bypasses DisputeGame)

**File:** `FaultProofVM.sol:100`

```solidity
modifier onlyDisputeGame() {
    require(msg.sender == disputeGame || msg.sender == owner, "Only DisputeGame");
    _;
}
```

The owner is also authorized to call `verifyStep`, allowing them to unilaterally decide dispute outcomes.

---

## H-03. No Refund for Excess ETH in `lockBond` — Value Leak

**File:** `BondManager.sol:127-131`

Same root cause as C-04. Even if C-04 is fixed by `msg.value >= bondAmount`, excess should be refunded. Combined with the `receive()` fallback, the BondManager silently accumulates ETH with no withdrawal mechanism.

---

## H-04. Malicious Watchtower Can Inflate Batch Confirmations

**File:** `ChallengePeriod.sol:153-159, 184-194`

`confirmBatch()` has no cryptographic proof that the batch is valid — it's purely a reputation-based attestation. A compromised watchtower can:
- Confirm non-existent batches (the `exists` check can be bypassed if `sequencerFacet == address(0)`)
- Reduce challenge periods for their own fraudulent withdrawals

When removed, prior confirmations persist in `batchConfirmationCount`.

---

# 🟡 MEDIUM

## M-01. Centralization Risks — No Timelock on Admin Functions

Multiple `onlyOwner` functions across all contracts can change:
- Bond amounts, protocol share, treasury (`BondManager`)
- Response timeout, max disputes (`DisputeGame`)
- Size tiers, watchtower factors, authorized contracts (`ChallengePeriod`)
- Sequencer set (`SequencerFacetV3`)

Single-step ownership transfer with no timelock. Compromised owner key = total loss of funds.

## M-02. Inconsistent Access Control — Mixed `require` and Custom Errors

`DisputeGame.sol:377-390` uses `require(msg.sender == owner, "...")` while other parts use `revert OnlyOwner()`. Inconsistent patterns risk missing access controls on future changes.

## M-03. `totalBatchesSubmitted - totalBatchesDisputed` Can Underflow

**File:** `ChallengePeriod.sol:280`

```solidity
uint256 cleanBatches = totalBatchesSubmitted - totalBatchesDisputed;
```

If `recordBatchDisputed()` is called more times than `recordBatchSubmitted()`, this reverts (Solidity 0.8+ checked arithmetic). While both are access-controlled, this creates a DoS vector if the accounting gets out of sync.

## M-04. Non-Reentrant Modifier Custom Implementation

**File:** `BondManager.sol:86-93`

Custom mutex (`unlocked = 1/2`) instead of OpenZeppelin's battle-tested `ReentrancyGuard`. While likely correct for this simple case, it increases audit surface.

## M-05. `confirmBatch()` Can Confirm Non-Existent Batches

**File:** `ChallengePeriod.sol:191`

```solidity
if (sequencerFacet != address(0)) {
    (,,,,,,,, bool exists) = IStateCommitmentReader(sequencerFacet).getStateCommitment(_batchNumber);
    require(exists, "Batch not found");
}
```

If `sequencerFacet == address(0)` (default after construction), the existence check is skipped entirely, and watchtowers can confirm any batch number.

---

# 🟢 LOW

## L-01. Missing Events on Critical State Changes
- `setDisputeGame`, `setProtocolShareBps`, `setTreasury`, `setResponseTimeout`, `setMaxDisputesPerBatch`

## L-02. `receive()` Fallback Accepts ETH Indiscriminately
Any ETH sent to BondManager is trapped with no withdrawal function (unless routed through bonds/stake).

## L-03. `depositSequencerStake` Accepts Stake for Any Address (Including Non-Sequencers)
No check that `_sequencer` is actually authorized as a sequencer.

---

# 🧪 Test Coverage Gaps

The test file `FraudProofAudit.t.sol`:
- **Never tests bisection** — all tests go directly to `resolveDispute()` for single-step batches
- **Doesn't test the infinite loop** case
- **Doesn't test ERC20 verification** with real slot keys
- **Doesn't test state hash compatibility** between SequencerFacetV3 and FaultProofVM
- **Uses flat `keccak256` hashes** (not Merkle roots), masking the incompatibility in C-02

---

## 🚨 Verdict: DO NOT DEPLOY

| Severity | Count |
|----------|-------|
| Critical | 6 |
| High     | 4 |
| Medium   | 5 |
| Low      | 3 |

The bisection algorithm is logically broken (C-01, C-03), the state verification uses incompatible hash schemes (C-02), the ERC20 verifiers have no slot-key validation (C-05), and bonds can be over-collateralized with no refund (C-04). The system requires a **complete redesign of the core verification pipeline** before any production deployment.

Done. The full audit report is above. The headline: **6 critical, 4 high vulnerabilities** — the bisection algorithm is mathematically broken (infinite loop), the VM hash scheme is incompatible with real L2 state roots, and ERC20 verifiers accept arbitrary storage slots. This code should not be deployed without a fundamental redesign.