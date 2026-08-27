# Gitleaks Triage - 2026-08-25

## Scope and handling rules

This review used redacted JSON reports. Secret and match values were never
printed into this document. Findings were classified from repository path,
field name, value shape, commit metadata, and surrounding structure only.

Scanned scopes:

- TeQoin integration repository Git history (`--all`)
- Mainnet candidate contract repository Git history
- Full imported `teqoin-geth` history
- TeQoin-authored `teqoin-geth` range (`916d6a441..HEAD`)

## Result summary

| Scope | Findings | Verdict |
| --- | ---: | --- |
| TeQoin integration history | 4 | 1 true positive, 3 false positives |
| Mainnet candidate history | 8 | 8 false positives |
| TeQoin-authored geth commits | 0 | Clean for the scanned range |
| Full imported geth history | 10,540 | Upstream fixture corpus; exclude from TeQoin-authored secret gate |

The integration remote heads, tags, and pull-request refs available on
2026-08-25 were fetched and scanned with `--log-opts=--all`. The result is four
findings, not 39. Three are public EVM addresses and one is the retired
sequencer private key described below.

The earlier count of 12 combined two independent scan scopes: four findings in
the integration repository and eight findings in the nested mainnet-contracts
repository. It was not a 12-finding result for one CI scope.

Public GitHub Actions metadata was also checked against the exact historical
refs:

- Security run `28515360524`, commit `0e717...`, passed the secret scan; its
  failure was the dependency-review job.
- Security run `28679762634`, commit `8780d082...`, failed the secret-scan job.
  Scanning that exact commit reproduces the same four integration findings.
- Security run `28680008697`, commit `0431dc58...`, reports a Gitleaks step
  failure, but scanning that exact commit produces zero findings. This is a
  workflow/tool execution failure rather than evidence of 39 secrets.
- Another historical run failed while installing Gitleaks and therefore did
  not produce a valid finding count.

No reviewed run or exact-ref scan supports a count of 39 Gitleaks findings.
That number must not be used as a security metric unless a redacted artifact
from a different repository or workflow is supplied and independently mapped.

## Finding ledger

| ID | Repository | Location | Rule | Classification | Verdict | Required action |
| --- | --- | --- | --- | --- | --- | --- |
| GL-001 | integration | `sequencer/.env:23` at `a2df2164fbb4` | `generic-api-key` | 20-byte EVM token address | False positive | Use a narrow key/path-aware allowlist if CI needs it. |
| GL-002 | integration | `sequencer/.env:23` at `9798948d83f0` | `generic-api-key` | 20-byte EVM token address | False positive | Same as GL-001. |
| GL-003 | integration | `sequencer/.env:19` at `4356d7c7aaf3` | `generic-api-key` | 20-byte EVM token address | False positive | Same as GL-001. |
| GL-004 | integration | `sequencer/.env:22` at `644c93dbe88a` | `generic-api-key` | 32-byte private-key-shaped value under `SEQUENCER_PRIVATE_KEY` | **True positive** | Key is retired and has no current protocol role; remove residual future-use references, sweep residual funds through an approved treasury operation, then coordinate a history rewrite. |
| GL-005 | mainnet contracts | `deployments/rehearsal-l2.json:10` at `4b44bb075d41` | `generic-api-key` | 20-byte `l2TokenFactory` address | False positive | Narrow structured-fixture allowlist only. |
| GL-006 | mainnet contracts | `deployments/abandoned-l2-candidate-20260803-wrong-signer.json:10` at `4b44bb075d41` | `generic-api-key` | 20-byte `l2TokenFactory` address | False positive | Narrow structured-fixture allowlist only. |
| GL-007 | mainnet contracts | `deployments/testnet-l2-candidate-20260803.json:11` at `4b44bb075d41` | `generic-api-key` | 20-byte `l2TokenFactory` address | False positive | Narrow structured-fixture allowlist only. |
| GL-008 | mainnet contracts | `deployments/rehearsal-l1.json:13` at `4b44bb075d41` | `generic-api-key` | 20-byte `l2TokenFactory` address | False positive | Narrow structured-fixture allowlist only. |
| GL-009 | mainnet contracts | `deployments/rehearsal-l1.json:19` at `4b44bb075d41` | `generic-api-key` | 20-byte `tokenPairRegistry` address | False positive | Narrow structured-fixture allowlist only. |
| GL-010 | mainnet contracts | `deployments/sepolia-l1-candidate-20260803.json:13` at `4b44bb075d41` | `generic-api-key` | 20-byte `l2TokenFactory` address | False positive | Narrow structured-fixture allowlist only. |
| GL-011 | mainnet contracts | `deployments/sepolia-l1-candidate-20260803.json:21` at `4b44bb075d41` | `generic-api-key` | 20-byte `tokenPairRegistry` address | False positive | Narrow structured-fixture allowlist only. |
| GL-012 | mainnet contracts | `test-vectors/commitments-v1.json:23` at `253394949555` | `generic-api-key` | 32-byte public commitment/hash | False positive | Narrow test-vector allowlist only. |

## Imported geth history

The full geth history reports 10,540 `generic-api-key` matches across 926
paths. The concentration is in upstream cryptographic/state-test snapshots,
including `tests/files/StateTests/**`, devp2p fixtures, and historical Swarm
snapshots. These are public deterministic test values rather than TeQoin
credentials.

The TeQoin-authored commit range from the pinned upstream base
`916d6a441` through current `HEAD` reports zero findings. CI should scan:

1. the TeQoin-authored commit range as a blocking gate; and
2. the imported upstream baseline separately as a pinned, reviewed baseline.

It should not broadly disable rules for the entire geth repository.

## Remediation status

- `sequencer/.env` is no longer tracked and is ignored by
  `sequencer/.gitignore`.
- Removing the file from the current tree does not remove GL-004 from history.
- GL-004 maps to public address
  `0x050bF90cc79D7a4acA382B233002303Fb7baA5a3`. The active testnet-1 contracts,
  candidate contracts, service units, and deployment manifests were checked.
  The address has no current owner, sequencer, finalizer, proposer, guardian,
  bridge-processor, or oracle-updater role. There is therefore no on-chain role
  to rotate. The key remains compromised and must never be reused.
- A candidate genesis template still funded the retired address. That
  allocation was removed and a regression test now rejects its reintroduction.
- Small residual L1/L2 balances remain directly exposed. Moving them is a
  treasury operation, not a protocol-role rotation, and requires an explicit
  approved destination.
- History rewriting must happen only after coordination with every clone/fork.
- A broad baseline that suppresses GL-004 is not acceptable.
- The 39-vs-12 discrepancy is resolved for the known integration and nested
  contract repositories. Reopen it only if a redacted artifact identifies a
  distinct repository, ref set, or workflow.

## Safe CI policy

- Fail on every new finding outside a reviewed baseline.
- Allowlist only exact public-address/test-vector fields, not whole deployment
  directories and never all 32-byte hex strings.
- Maintain a pinned upstream geth baseline separately from TeQoin-authored
  changes.
- Upload redacted SARIF/JSON as a restricted CI artifact for deterministic
  triage.
- Never paste detected values into issues, pull requests, logs, or reports.
