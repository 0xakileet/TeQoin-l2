# Retired Sequencer Key Incident - 2026-08-25

## Executive result

A private key was committed historically under `SEQUENCER_PRIVATE_KEY`. The key
must be considered permanently compromised. Its public address is:

`0x050bF90cc79D7a4acA382B233002303Fb7baA5a3`

The address does **not** currently authorize any audited protocol action on
testnet-1 or the isolated mainnet-candidate deployments. No on-chain role
rotation is required. Material residual native balances left the retired
address. The selected Sepolia destination uses an intentional EIP-7702 smart
account receive path, so the Sepolia value was forwarded to its configured
beneficiary as designed. This does not reactivate the retired key. The wallet
review is documented in `docs/security/DEPLOYER_EIP7702_INCIDENT_20260825.md`.
The retired sequencer key itself is **closed** and must never be reused.

## Historical source

- Commit: `644c93dbe88a012bd66739cf9792388ce46de6ba`
- Commit subject: `start`
- Commit timestamp: `2025-12-23T21:03:19+01:00`
- Historical path: `sequencer/.env`
- Historical field: `SEQUENCER_PRIVATE_KEY`

The private value is intentionally omitted from this report.

## Authority verification

The following current roles were queried or inspected and do not resolve to the
retired address:

| Scope | Role checked | Current result |
| --- | --- | --- |
| Testnet-1 L1 diamond | owner | Different address |
| Testnet-1 L1 diamond | registered/active sequencer | Retired address is not registered |
| Testnet-1 L2 bridge | owner and deposit processor | Different addresses |
| Testnet-1 L1 gas-price oracle | owner and updater | Different addresses |
| Candidate L1 diamond | timelock owner and proposer | Different addresses |
| Candidate SystemConfig | owner and guardian | Different addresses |
| Candidate L2 bridge | immutable deposit processor | Different address |
| Host services | systemd/nginx/infrastructure configuration | No reference found |

The address is an EOA on both Sepolia and TeQoin L2. It is not exposed through
the audited local RPC unlocked-account list.

## Remediation completed

- The retired address was removed from the candidate L2 genesis allocation.
- `TestGenesisDoesNotFundRetiredSequencer` prevents it from being funded again
  by the rollout template.
- The affected Go rollout package passes its regression suite.
- Current `.env` files remain ignored and untracked.

## Residual-balance sweep

The requested destination, `0x905179aA177fD8727ce67479Fb562f2472704b31`,
was independently confirmed as both the live Sepolia diamond owner and the live
TeQoin L2 bridge owner before signing.

| Chain | Transaction | Result | Value transferred |
| --- | --- | --- | ---: |
| Sepolia | `0x8a18a348b76c7c4143dfe3702c7f237f2efa131b821770f23bd90edae73bc694` | Success, block `11564473`; destination delegation forwarded the value to its beneficiary | `49527275212651000` wei |
| TeQoin L2 | `0x8bcd9a902a4a93fbebc39c551fc2157e352a2191fd75b0e37ca1e46300e75f68` | Success, block `3324101` | `961016214119136` wei |

The Sepolia destination has an intentional EIP-7702 delegation to
`0xff0bdcd00357eacf612ddc449aa590b90215a013`. Its receive path forwards value
to the configured beneficiary `0x6eba01d108a82235b0be311f78e5eefd7ccaf761`
and emits a receipt event. The successful sweep was verified with status `1`,
and emits a receipt event. The wallet owner confirmed that this forwarding
behavior and beneficiary are expected. The destination is not classified as
compromised.

One initial Sepolia attempt,
`0x4d46a5df3d565c2caf05b0e39eba93dcb70fe6f86abaa86de5eb8789b87d7675`,
used the EOA assumption of 21,000 gas. It reverted with status `0` because the
EIP-7702 receive path executes code. No value moved in that attempt. The retry
used RPC-estimated gas and succeeded.

Final retired-address balances:

- Sepolia: `2636023714000` wei
- TeQoin L2: `6498130938144` wei

Both remnants are below their chain's current minimum cost for another transfer
(including TeQoin's L1-data fee) and are classified as non-actionable economic
dust. Nonces are synchronized (`latest == pending`) after the sweep.

## Remaining hygiene actions

- Never reuse the key for any chain, signer, deployment, test, or CI task.
- Rewrite Git history only as a coordinated operation across every clone,
  branch, tag, fork, and CI cache; rotation/retirement takes precedence over
  history cleanup.
- Re-run all-ref secret scanning after the coordinated rewrite.

## Rotation decision

The rule was: if the exposed key authorizes anything, rotate it immediately and
confirm the role change on-chain. The audited address authorizes nothing, so an
on-chain rotation transaction would have no target and is not required. The
operational response is permanent retirement, removal of residual uses, and the
completed material-balance sweep documented above.

## Closure

**Closed on 2026-08-25.** Closure means the key has no protocol authority, no
material spendable balance, no current configuration reference, and regression
coverage prevents it from being funded by the candidate genesis template. It
does not make the historically disclosed private key safe to reuse.
