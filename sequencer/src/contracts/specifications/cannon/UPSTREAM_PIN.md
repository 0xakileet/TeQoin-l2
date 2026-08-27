# Cannon Upstream Pin

- Repository: `https://github.com/ethereum-optimism/optimism`
- Commit: `7f91e599c89fa309850f44debcd8ba84b98164e0`
- MIPS contract: `packages/contracts-bedrock/src/cannon/MIPS64.sol`
- MIPS state version: `8`
- Reported contract semantic version: `1.10.1`
- Toolchain declared by upstream: Go `1.26.4`
- License: MIT for Cannon components; preserve upstream notices in every redistribution.

The sparse source checkout is stored in `/data/TeQoin/vendor/optimism`. It is a pinned review/build dependency and is not a TeQoin deployment artifact.

Verification performed locally:

`go test ./cannon/mipsevm/multithreaded -run TestState_EncodeWitness -count=1`

Result: passed using the isolated `/opt/go1.26.4` toolchain.
