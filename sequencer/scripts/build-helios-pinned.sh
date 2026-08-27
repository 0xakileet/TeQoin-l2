#!/usr/bin/env bash
set -Eeuo pipefail

readonly EXPECTED_REPOSITORY='https://github.com/a16z/helios.git'
readonly EXPECTED_TAG='0.11.1'
readonly EXPECTED_COMMIT='204c998a927348e1c000a664f08d5b37b1b0d924'
readonly EXPECTED_COMMIT_EPOCH='1772227266'
readonly EXPECTED_CARGO_LOCK_SHA256='8ade6ff7a9c162ffed2b468852d49aaca5dc6c61f40a831636186ff4ccd9519c'
readonly EXPECTED_SOURCE_ARCHIVE_SHA256='1706f3e9ea84ed707d8be8f6cca48e40796606f426ecf85d125f5ec638caa31e'
readonly EXPECTED_BINARY_SHA256='309a5f9c16bdfb871ecd6bf2469e02aa1c64a22afdbb5f8889af1628c7a9593b'
readonly EXPECTED_RUSTC='rustc 1.95.0 (59807616e 2026-04-14)'
readonly EXPECTED_CARGO='cargo 1.95.0 (f2d3ce0bd 2026-03-21)'
readonly CANONICAL_TARGET_DIR='/tmp/helios-repro-a'

usage() {
  cat <<'EOF'
Usage: build-helios-pinned.sh SOURCE_DIR OUTPUT_PATH

SOURCE_DIR must be a clean checkout of a16z/helios tag 0.11.1. Dependencies
must already be available in Cargo's cache because the build is frozen/offline.
The target path is intentionally fixed because vendored OpenSSL embeds it.
EOF
}

if [[ $# -ne 2 ]]; then
  usage >&2
  exit 64
fi

readonly SOURCE_DIR="$(realpath "$1")"
readonly OUTPUT_PATH="$2"

for command_name in cargo git install realpath rustc sha256sum; do
  command -v "$command_name" >/dev/null || {
    printf 'Missing required command: %s\n' "$command_name" >&2
    exit 69
  }
done

[[ "$(rustc --version)" == "$EXPECTED_RUSTC" ]] || {
  printf 'Unexpected rustc toolchain: %s\n' "$(rustc --version)" >&2
  exit 65
}
[[ "$(cargo --version)" == "$EXPECTED_CARGO" ]] || {
  printf 'Unexpected cargo toolchain: %s\n' "$(cargo --version)" >&2
  exit 65
}
[[ "$(git -C "$SOURCE_DIR" rev-parse HEAD)" == "$EXPECTED_COMMIT" ]] || {
  printf 'Helios source is not at the approved commit\n' >&2
  exit 65
}
[[ "$(git -C "$SOURCE_DIR" remote get-url origin)" == "$EXPECTED_REPOSITORY" ]] || {
  printf 'Helios origin is not the approved upstream repository\n' >&2
  exit 65
}
[[ "$(git -C "$SOURCE_DIR" describe --tags --exact-match HEAD)" == "$EXPECTED_TAG" ]] || {
  printf 'Helios source is not at the approved tag\n' >&2
  exit 65
}
git -C "$SOURCE_DIR" diff --quiet --exit-code
git -C "$SOURCE_DIR" diff --cached --quiet --exit-code
[[ -z "$(git -C "$SOURCE_DIR" status --short --untracked-files=normal)" ]] || {
  printf 'Helios source checkout is not clean\n' >&2
  exit 65
}
[[ "$(sha256sum "$SOURCE_DIR/Cargo.lock" | awk '{print $1}')" == "$EXPECTED_CARGO_LOCK_SHA256" ]] || {
  printf 'Cargo.lock checksum mismatch\n' >&2
  exit 65
}
[[ "$(git -C "$SOURCE_DIR" archive --format=tar HEAD | sha256sum | awk '{print $1}')" == "$EXPECTED_SOURCE_ARCHIVE_SHA256" ]] || {
  printf 'Source archive checksum mismatch\n' >&2
  exit 65
}

mkdir -p "$CANONICAL_TARGET_DIR"
mkdir -p "$(dirname "$OUTPUT_PATH")"

export CARGO_INCREMENTAL=0
export CARGO_TARGET_DIR="$CANONICAL_TARGET_DIR"
export LC_ALL=C
export SOURCE_DATE_EPOCH="$EXPECTED_COMMIT_EPOCH"
export TZ=UTC
export RUSTFLAGS="-C strip=symbols -C link-arg=-Wl,--build-id=none --remap-path-prefix=${SOURCE_DIR}=/usr/src/helios"

(
  cd "$SOURCE_DIR"
  cargo build --release --frozen --offline -p helios-cli
)

readonly BUILT_BINARY="$CANONICAL_TARGET_DIR/release/helios"
readonly ACTUAL_BINARY_SHA256="$(sha256sum "$BUILT_BINARY" | awk '{print $1}')"
[[ "$ACTUAL_BINARY_SHA256" == "$EXPECTED_BINARY_SHA256" ]] || {
  printf 'Binary checksum mismatch: got %s\n' "$ACTUAL_BINARY_SHA256" >&2
  exit 65
}

install -m 0755 "$BUILT_BINARY" "$OUTPUT_PATH"
printf 'Built Helios %s at %s\n' "$EXPECTED_TAG" "$OUTPUT_PATH"
printf 'sha256=%s\n' "$ACTUAL_BINARY_SHA256"
