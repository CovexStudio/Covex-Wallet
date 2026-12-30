#!/bin/sh
# A separate opt-in operator package. Does not install, connect or start any service.
set -eu
umask 077
cd "$(dirname "$0")"
case "$#" in 1) ;; *) echo 'Usage: pack.sh /absolute/path/to/new-output-directory' >&2; exit 2 ;; esac
case "$1" in /*) ;; *) echo 'Use a new absolute output directory.' >&2; exit 2 ;; esac
[ ! -e "$1" ] && [ ! -L "$1" ] || { echo 'Output already exists.' >&2; exit 2; }
node build.mjs
mkdir "$1"
out=$(cd "$1" && pwd -P)
tmp=$(mktemp -d "$out/.stage-XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
trap 'exit 1' INT TERM HUP
mkdir "$tmp/ops" "$tmp/web"
cargo build --offline --locked --release --jobs 1 --message-format=json >"$tmp/artifacts"
node --input-type=module - "$tmp" <<'JS'
import { readFileSync, writeFileSync, lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { operatorProfile } from '../build.mjs'
const tmp = process.argv[2]
const sha = data => createHash('sha256').update(data).digest('hex')
const files = ['index.html', 'connect.html', 'identity.json', 'wallet.css', 'wallet.mjs',
  'sdk.mjs', 'borsh.mjs', 'kaspa.wasm', 'kaspa-license.txt']
const profile = operatorProfile()
const info = JSON.parse(readFileSync('dist/identity.json'))
assert.equal(info.schema, 'covex.test-wallet.release.v1')
assert.deepEqual(info.networks, ['testnet-10', 'testnet-14'])
assert.equal(info.target, 'web')
assert.equal(info.operator, true)
for (const [name, value] of Object.entries(profile)) assert.equal(info[name], value)
assert.deepEqual(readdirSync('dist').sort(), files.sort())
for (const name of files) {
  const path = join('dist', name)
  assert.ok(lstatSync(path).isFile())
  const data = readFileSync(path)
  if (name !== 'identity.json') assert.equal(sha(data), info.sha256[name])
  if (name === 'index.html') assert.ok(data.includes(' ' + profile.operatorUrl + '"'))
  if (name === 'connect.html') assert.ok(data.includes("connect-src 'self'\"") && !data.includes(profile.operatorUrl))
  if (name === 'wallet.mjs') assert.ok(data.includes('const operatorEnabled = true;'))
  writeFileSync(join(tmp, 'web', name), data, { flag: 'wx' })
}
for (const name of ['test-wallet.conf.in','reader.service']) {
  assert.ok(lstatSync(name).isFile())
  const body = readFileSync(name)
  if (name.endsWith('.in')) assert.equal(sha(body), info.edgeSha256)
  else assert.ok(body.includes('Environment=COVEX_TEST_OPERATOR_ROUTE=' + profile.operatorUrl + '\n'))
  writeFileSync(join(tmp, 'ops', name), body, {flag: 'wx'})
}
const bin = 'covex-testnet14-read'
const artifacts = readFileSync(join(tmp,'artifacts'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  .filter(e => e.reason === 'compiler-artifact' && e.target.name === bin && e.target.kind.includes('bin') && !e.profile.test)
assert.equal(artifacts.length, 1)
const path = artifacts[0].executable
assert.ok(lstatSync(path).isFile())
writeFileSync(join(tmp, 'ops', bin), readFileSync(path), { flag: 'wx' })
JS
(
    cd "$tmp"
    LC_ALL=C; export LC_ALL
    sha256sum ops/* web/* > SHA256SUMS
    sha256sum --strict -c SHA256SUMS >/dev/null
    chmod 0755 web ops
    chmod 0644 SHA256SUMS web/* ops/*
    chmod 0755 ops/covex-testnet14-read
    tar --sort=name --format=ustar --mtime=@0 --owner=0 --group=0 --numeric-owner \
        -cf "$tmp/site.tar" SHA256SUMS ops web
)
gzip -n -9 <"$tmp/site.tar" >"$tmp/covex-test-wallet-reader.tar.gz"
mv "$tmp/covex-test-wallet-reader.tar.gz" "$out/"
cd "$out"
sha256sum covex-test-wallet-reader.tar.gz > covex-test-wallet-reader.tar.gz.sha256
echo 'Testnet 14 read-only package prepared. No host files changed.'
