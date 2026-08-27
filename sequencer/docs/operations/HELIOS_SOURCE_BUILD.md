# Reproducing the Pinned Helios Build

## Approved source

TeQoin builds Helios from source. Precompiled release assets are not accepted
for the staging trust boundary.

| Field | Approved value |
| --- | --- |
| Upstream | `https://github.com/a16z/helios.git` |
| Tag | `0.11.1` |
| Commit | `204c998a927348e1c000a664f08d5b37b1b0d924` |
| Rust | `rustc 1.95.0 (59807616e 2026-04-14)` |
| Cargo | `cargo 1.95.0 (f2d3ce0bd 2026-03-21)` |
| Expected binary SHA-256 | `309a5f9c16bdfb871ecd6bf2469e02aa1c64a22afdbb5f8889af1628c7a9593b` |

The complete provenance record is
`ops/build-manifests/helios-0.11.1-linux-x86_64-20260825.json`.

## Canonical build path

The approved binary is reproducible only when Cargo uses the exact target path
`/tmp/helios-repro-a`. Helios's vendored OpenSSL build embeds its absolute
`CARGO_TARGET_DIR` in the resulting binary. Building identical source under a
different target path therefore produces a different binary SHA-256.

This path dependence is not evidence of a source change, but it is part of the
approved artifact recipe. Anyone verifying the published hash must use the
canonical target path. A build under another path may be source-equivalent, but
it is not byte-for-byte verification of the approved artifact.

## Build procedure

Use a clean checkout at the approved tag and commit. Ensure the locked Cargo
dependencies are already cached, then run:

```bash
git clone https://github.com/a16z/helios.git /tmp/helios-0.11.1-source
git -C /tmp/helios-0.11.1-source checkout 204c998a927348e1c000a664f08d5b37b1b0d924
./scripts/build-helios-pinned.sh \
  /tmp/helios-0.11.1-source \
  /tmp/helios-0.11.1
sha256sum /tmp/helios-0.11.1
```

The script fails closed if the repository, tag, commit, source archive,
`Cargo.lock`, toolchain, target path, or final binary hash differs from the
approved recipe. It builds with `--frozen --offline` and does not start a
service.

## Runtime gate

Reproducing the binary does not authorize Helios activation. A current,
independently approved weak-subjectivity checkpoint is also required. See
`docs/operations/HELIOS_CHECKPOINT_GOVERNANCE.md`.
