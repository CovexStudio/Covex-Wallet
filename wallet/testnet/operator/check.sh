#!/bin/bash
# Execute from a disposable loopback-only network namespace, after installing the locked toolchain.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../../.."
test "$(ip -o link |wc -l)" -eq 1
test -z "$(ip route list default)"
test -z "$(ip -6 route list default)"
python3 -IB -c 'import socket;assert socket.if_nameindex()==[(1,"lo")]'
test -n "$CARGO_TARGET_DIR" && test -n "$TMPDIR"
tmp=$(mktemp -d "$TMPDIR/reader-ci-XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
export CARGO_NET_OFFLINE=true CARGO_BUILD_JOBS=1
(
    cd wallet/testnet/operator
    cargo fmt --all --check
    cargo clippy --locked --offline --all-targets -- -D warnings
    timeout -k 5s 90s cargo test --locked --offline -j1 -- --test-threads=1
)
(
    export COVEX_TEST_OPERATOR_TN14=1
    export COVEX_TEST_OPERATOR_ROUTE=wss://test-wallet.covex.studio/kaspa/testnet-14/wrpc/json
    if sh wallet/testnet/pack-web.sh "$tmp/rejected" >/dev/null 2>&1; then
      echo 'Static-only package accepted an operator flag.' >&2
      exit 1
    fi
    test ! -e "$tmp/rejected"
    sh wallet/testnet/operator/pack.sh "$tmp/first"
    sh wallet/testnet/operator/pack.sh "$tmp/second"
)
kit=covex-test-wallet-reader.tar.gz
cmp "$tmp/first/$kit" "$tmp/second/$kit"
mkdir "$tmp/contents"
tar -xzf "$tmp/first/$kit" --no-same-owner -C "$tmp/contents"
(
  cd "$tmp/contents"
  sha256sum --strict -c SHA256SUMS
  test -x ops/covex-testnet14-read
  test -f ops/reader.service
  test "$(find web -type f |wc -l)" -eq 9
  test "$(find ops -type f |wc -l)" -eq 3
)
node --test --test-concurrency=1 wallet/testnet/operator/frontend.test.mjs
echo 'Both operator packages match. Static web and extension remain separate.'
