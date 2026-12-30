#!/bin/sh
# Stage a deterministic, static, test-only archive. No DNS, deployment or reload.
set -eu
umask 077
cd "$(dirname "$0")"
case "$#" in 1) ;; *) echo 'Usage: pack-web.sh /absolute/path/to/new-output-directory' >&2; exit 2 ;; esac
case "$1" in /*) ;; *) echo 'Use a new absolute output directory.' >&2; exit 2 ;; esac
[ ! -e "$1" ] && [ ! -L "$1" ] || { echo 'Output already exists.' >&2; exit 2; }
[ "$(printenv COVEX_TEST_OPERATOR_TN14 || printf '0')" = 0 ] || { echo 'Static-only package requires operator disabled.' >&2; exit 2; }
mkdir "$1"
out=$(cd "$1" && pwd -P)
tmp=$(mktemp -d "$out/.stage-XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
trap 'exit 1' INT TERM HUP
mkdir "$tmp/ops" "$tmp/web"
cp test-wallet.conf "$tmp/ops/"
node --input-type=module - "$tmp/web" <<'JS'
import { readFileSync, writeFileSync, lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
const dir = '../web/dist'
const files = ['index.html', 'connect.html', 'identity.json', 'wallet.css', 'wallet.mjs',
  'sdk.mjs', 'borsh.mjs', 'kaspa.wasm', 'kaspa-license.txt']
const info = JSON.parse(readFileSync(join(dir, 'identity.json')))
assert.equal(info.schema, 'covex.test-wallet.release.v1')
assert.deepEqual(info.networks, ['testnet-10', 'testnet-14'])
assert.equal(info.target, 'web')
assert.equal(info.operator, false)
assert.deepEqual(readdirSync(dir).sort(), files.sort())
for (const name of files) {
  const path = join(dir, name)
  assert.ok(lstatSync(path).isFile())
  const data = readFileSync(path)
  if (name !== 'identity.json') assert.equal(createHash('sha256').update(data).digest('hex'), info.sha256[name])
  writeFileSync(join(process.argv[2], name), data, { flag: 'wx' })
}
JS
(
    cd "$tmp"
    LC_ALL=C; export LC_ALL
    sha256sum ops/* web/* > SHA256SUMS
    sha256sum --strict -c SHA256SUMS >/dev/null
    chmod 0755 web ops
    chmod 0644 SHA256SUMS web/* ops/*
    tar --sort=name --format=ustar --mtime=@0 --owner=0 --group=0 --numeric-owner \
        -cf "$tmp/site.tar" SHA256SUMS ops web
)
gzip -n -9 <"$tmp/site.tar" >"$tmp/covex-test-wallet.tar.gz"
mv "$tmp/covex-test-wallet.tar.gz" "$out/"
cd "$out"
sha256sum covex-test-wallet.tar.gz > covex-test-wallet.tar.gz.sha256
echo 'Test-only static archive and checksum prepared. No host configuration installed.'
