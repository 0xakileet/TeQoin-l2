# Sepolia Deployer EIP-7702 Review - 2026-08-25

## Decision

The account owner confirmed that the EIP-7702 delegation on
`0x905179aA177fD8727ce67479Fb562f2472704b31` is intentional. It is a smart
account receive path that forwards incoming value to the configured
beneficiary. The compromise classification is withdrawn and the security
incident is closed.

The account is nevertheless unsuitable as a long-lived protocol administrator:
ordinary incoming value is forwarded, so keeping it funded for administrative
transactions is unreliable. Testnet-1 roles are being rotated to a fresh plain
EOA, and private staging uses independently generated role-separated keys.

## On-chain evidence

At Sepolia block `11473778`, transaction
`0x61240090c3f1309805afb17ec6ab7163bb090a6f5f61d276f4b1b3b4767c2128`
installed this EIP-7702 delegation:

`0xef0100ff0bdcd00357eacf612ddc449aa590b90215a013`

The authorization names implementation
`0xff0bdcd00357eacf612ddc449aa590b90215a013`, chain ID `11155111`, and authority
nonce `105`. The outer type-4 transaction is also signed by the deployer,
targets itself, carries empty calldata, and succeeded.

The implementation forwards every empty-calldata value transfer to
`0x6eba01d108a82235b0be311f78e5eefd7ccaf761`, except calls made by that same
beneficiary. Non-empty calldata sent directly to the delegated account reverts.
The implementation is used by other delegated Sepolia accounts and is not part
of the TeQoin protocol source. Its use here was separately confirmed by the
account owner as expected wallet behavior.

Two earlier direct transfers signed by the deployer sent value to the same
beneficiary:

| Block | Transaction | Value |
| ---: | --- | ---: |
| `10889740` | `0xe591f6d874d3f9ee91b92b384e2c7aad25ebc3ded99c0498ee48cacc2d38e98f` | `49972731053701816` wei |
| `11449115` | `0x7af24c3571ec896fa69ee73f3503343728509a059bee6f43541d14bf9b7b0cd5` | `927216180580339353` wei |

These transactions are consistent with intentional use of the forwarding
wallet. They are not evidence of key compromise.

## Affected authority

Live queries on 2026-08-25 confirmed the account still controls:

| Scope | Role |
| --- | --- |
| Testnet-1 Sepolia diamond `0x2BD57c3Ca216F0D38B18BCFD14595F12DfB13C35` | owner |
| Testnet-1 L2 bridge `0xBC6ad4965241EA4260eb571C936576a4F537D67B` | owner |
| Testnet-1 L2 faucet `0xC19813C768eF259C3d2B0180062813EAd54c9AC2` | owner |

The isolated candidate L1 diamond is owned by its timelock, and candidate
SystemConfig ownership/guardian roles do not resolve to this EOA. The
delegation is present on Sepolia; the same address has empty code on TeQoin L2.

## Operational state

- The delegation is intentional and will not be cleared.
- The account is retired from staging and future mainnet role assignment.
- Candidate/staging keys must be generated independently and stored outside
  Git, chat, shell history, and ordinary environment files.
- Testnet-1 owner-role rotation is an operational hardening task, not incident
  containment.

## Required operational actions

1. Create fresh governance/guardian identities using the approved staging key
   ceremony; do not derive them from this EOA.
2. Transfer every EOA-held testnet owner role to the approved Safe/timelock or
   fresh emergency replacement, using the smallest reviewed transaction set.
3. Verify role changes through independent RPCs and emitted events.
4. Keep the address denied in staging deployment preflight checks because it is
   a retired testnet-1 admin, not because it is compromised.
5. Do not assign an EIP-7702 delegated account to staging signing roles.

## Current status

**Closed - delegation confirmed intentional.** Testnet-1 role rotation remains
in progress because of gas-funding reliability, and the address remains
ineligible for staging or mainnet roles by operational policy.
